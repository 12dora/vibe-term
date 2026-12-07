import {
  type AcceleratedLayerLoader,
  type AcceleratedMainLayer,
  AcceleratedSlot,
  loadAcceleratedLayer,
} from './accelerated-layer';
import { CellStyleResolver } from './canvas-cell-style';
import {
  type LayerSurface,
  type LayerSurfaceSize,
  createLayerSurface,
  gridLayerSize,
  paintCellRects,
  sizeLayerSurfaces,
} from './canvas-layer-surface';
import { type LinkUnderlineSegment, drawLinkUnderlineSegments } from './canvas-link-underlines';
import { Canvas2DMainLayer, type MainLayerMetrics } from './canvas-main-layer';
import {
  expandNeighborRows,
  resolveEffectiveDirty,
  shouldDrawAllRows,
  wantsScrollBlit,
} from './canvas-renderer-draw-plan';
import {
  canvasSurfaceUnchanged,
  measureMaxTextRun,
  resolveGlyphBox,
  sameSelectionRects,
  toDeviceCell,
} from './canvas-renderer-metrics';
import { CursorLayer } from './cursor-layer';
import { PredictionLayer, type PredictionPalette } from './prediction-layer';
import type {
  GhosttyCellDimensions,
  GhosttyRenderRow,
  GhosttyRenderSnapshotMeta,
  GhosttySelectionRect,
  GhosttyTheme,
  PredictionOverlay,
} from './types';

type CanvasRendererOptions = {
  screenElement: HTMLElement;
  theme: GhosttyTheme;
  fontFamily: string;
  fontSize: number;
  /** 五张 canvas 的 CSS 尺寸变化后回调（cols×cellW / rows×cellH），供平移内容表面同步。 */
  onSurfaceSize?: (width: number, height: number) => void;
  /** GPU 主层的加载器；null 只用 Canvas 2D。缺省按环境懒加载 WebGL2。 */
  acceleration?: AcceleratedLayerLoader | null;
};

type EffectiveDirty = ReturnType<typeof resolveEffectiveDirty>;

// resize 清掉了哪些位图：none 都没动；main 只有当前主层（GPU / 2D 换手后补尺寸）；all 网格变了，全部层。
type SurfaceWipe = 'none' | 'main' | 'all';

/** urgent：主层换了、屏上内容已消失，必须同步重画；否则内容只是过期，下一帧重画即可。 */
export type RendererRepaintHandler = (urgent: boolean) => void;

type CanvasRendererFrame = {
  meta: GhosttyRenderSnapshotMeta;
  rows: GhosttyRenderRow[];
  cellDimensions: GhosttyCellDimensions;
  selectionRects?: GhosttySelectionRect[];
  selectionColor?: string;
  // canvas 在上次 render 后被 resize 清空了位图（HTML5 canvas.width 赋值副作用），
  // 或 terminal 显式请求全画（forceFullRepaint）：两种情形都必须忽略 dirty='clean'
  // 早退、强制按 'full' 重画所有行，否则屏幕空白（issue #45 bug 3）。
  forceFull?: boolean;
  // 本帧的光标状态是否「落定」。false = 这一帧是被输出字节触发的，可能落在应用一次
  // 整屏重绘的中途，此刻的光标位置只是笔尖所在（刚写完的那个字符后面那一格），不是
  // 应用这一帧的最终落点。此时只把光标状态挂起，等 commitCursor() 在输出静默的那一帧
  // 落笔。缺省（undefined）视为已落定，保持非输出触发路径（主题/尺寸/滚动）的原语义。
  cursorSettled?: boolean;
  scrollDelta?: number;
};

type CanvasRendererDebugState = {
  kind: 'canvas';
  backend: 'canvas2d' | 'webgl';
  frameCount: number;
  lastDrawnRows: number[];
};

export class CanvasRenderer {
  readonly kind = 'canvas';

  private readonly main: Canvas2DMainLayer;
  private readonly linkSurface: LayerSurface;
  private linkLayerWipes = 0;
  private readonly selectionSurface: LayerSurface;
  // 主画布之外的层；DOM 顺序 link、prediction、selection、cursor，prediction 在首个非空 overlay 时才创建。
  private readonly auxSurfaces: LayerSurface[];
  private theme: GhosttyTheme;
  private readonly fontSize: number;
  private cellDimensions: GhosttyCellDimensions = { width: 9, height: 17 };
  private metrics: MainLayerMetrics = {
    cols: 0,
    rows: 0,
    dpr: 1,
    deviceCellWidth: 9,
    deviceCellHeight: 17,
    deviceFontSize: 13,
    textTopGap: 0,
    textBaselineY: 0,
    glyphBoxHeight: 0,
    maxTextRun: 1,
  };
  private frameCount = 0;
  private lastDrawnRows: number[] = [];
  private readonly cellStyle: CellStyleResolver;
  // 上一帧的完整输入：拖拽期间 dpr/cell 变化时用它整帧重画（见 drawSelectionOnly）。
  private lastFrame: CanvasRendererFrame | null = null;
  private drawnSelectionRects: GhosttySelectionRect[] = [];
  private drawnSelectionColor = '';
  private readonly cursorLayer: CursorLayer;
  private readonly predictionLayer = new PredictionLayer();
  private readonly screenElement: HTMLElement;
  private readonly onSurfaceSize: ((width: number, height: number) => void) | null;
  // GPU 主层：工厂到达后启用，失效（上下文丢失 / 图集反复溢出）后本实例永久回到 Canvas 2D。
  private readonly accelSlot: AcceleratedSlot;
  private repaint: RendererRepaintHandler | null = null;
  // GPU 层退场后 2D 主画布仍是 0×0：下次 resize 只需把它撑回去。与位图被外部重置（iOS 回收
  // 位图，辅助层多半一起丢了）区分开，后者仍走全部层重建。
  private mainHandoffPending = false;

  constructor(options: CanvasRendererOptions) {
    this.onSurfaceSize = options.onSurfaceSize ?? null;
    this.theme = options.theme;
    this.fontSize = options.fontSize;
    this.cellStyle = new CellStyleResolver(options.fontFamily);

    options.screenElement.style.position = 'relative';
    options.screenElement.style.overflow = 'hidden';

    const { screenElement } = options;
    const main = createLayerSurface(screenElement, 'main');
    const link = createLayerSurface(screenElement, 'link');
    const selection = createLayerSurface(screenElement, 'selection');
    const cursor = createLayerSurface(screenElement, 'cursor');
    this.main = new Canvas2DMainLayer(main, this.cellStyle);
    this.linkSurface = link;
    this.selectionSurface = selection;
    this.screenElement = screenElement;
    this.auxSurfaces = [link, selection, cursor];
    this.cursorLayer = new CursorLayer(cursor.canvas, cursor.context);

    const loader = options.acceleration === undefined ? loadAcceleratedLayer : options.acceleration;
    this.accelSlot = new AcceleratedSlot(loader, {
      layerOptions: () => ({
        screenElement: this.screenElement,
        before: this.linkSurface.canvas,
        fontFamily: options.fontFamily,
        cellStyle: this.cellStyle,
      }),
      // GPU 接管期间 2D 主画布不再承载内容：缩成 0×0 释放位图（连同 blit 中转位图），回退时
      // resize 只把主画布撑回去。GPU 画布按当前网格立即定尺寸：不能靠「画布尺寸与网格不符」
      // 去触发 resize——新画布的默认 300×150 可能恰好等于目标尺寸。辅助层位图不受影响。
      onActivated: () => {
        this.main.canvas.width = 0;
        this.main.canvas.height = 0;
        this.main.canvas.style.visibility = 'hidden';
        this.main.resetStateCache();
        this.main.releaseScratch();
        this.mainHandoffPending = false;
        const { cols, rows, deviceCellWidth, deviceCellHeight, dpr } = this.metrics;
        if (cols > 0) {
          this.accel?.resize(
            gridLayerSize(cols, rows, deviceCellWidth, deviceCellHeight, dpr),
            this.metrics
          );
        }
      },
      onDeactivated: () => {
        this.main.canvas.style.visibility = '';
        this.mainHandoffPending = true;
      },
      repaint: () => this.repaint?.(true),
      requestRepaint: () => this.repaint?.(false),
    });
  }

  /** 渲染器自身使画面过期（切换主层、字体到达）时，由渲染协调器同步整屏重画。 */
  setRepaintHandler(repaint: RendererRepaintHandler | null): void {
    this.repaint = repaint;
  }

  get backend(): 'canvas2d' | 'webgl' {
    return this.accel ? 'webgl' : 'canvas2d';
  }

  private get accel(): AcceleratedMainLayer | null {
    return this.accelSlot.layer;
  }

  // 不可见的保活面板不占 GPU 上下文（浏览器对活动 WebGL 上下文数有上限）：挂起时释放，
  // 恢复时同步重建，随后由协调器的强制全画画满。
  setSuspended(suspended: boolean): void {
    this.accelSlot.setSuspended(suspended);
  }

  setTheme(theme: GhosttyTheme): void {
    this.theme = theme;
    this.cellStyle.clearColors();
  }

  render(frame: CanvasRendererFrame): void {
    this.lastFrame = frame;
    this.frameCount += 1;
    this.lastDrawnRows = [];
    this.cellDimensions = frame.cellDimensions;
    const wipe = this.resize(frame.meta.cols, frame.meta.rows);
    const wiped = wipe === 'all';
    this.drawSelection(
      frame.selectionRects ?? [],
      frame.selectionColor ?? this.theme.selectionBackground,
      wiped
    );
    if (this.predictionLayer.hasOverlay) {
      this.predictionLayer.sync(this.predictionPalette(frame.meta.colors), wiped);
    }

    // canvas 位图被 resize 清空 / 外部强制全画 → 必须忽略 dirty='clean' 早退，
    // 否则屏幕空白（issue #45 bug 3）。
    const effectiveDirty = resolveEffectiveDirty(
      wipe !== 'none',
      frame.forceFull,
      frame.meta.dirty
    );

    if (effectiveDirty === 'clean') {
      this.updateCursor(frame, wiped);
      return;
    }

    if (this.accel && !this.paintAccelerated(frame, effectiveDirty)) {
      // GPU 本帧画不出：同一次调用里把 2D 主画布撑回网格尺寸并整屏画完，不重入 render()。
      this.accelSlot.abandon(false);
      this.resize(frame.meta.cols, frame.meta.rows);
      this.drawCanvas2dRows(frame, 'full');
    } else if (!this.accel) {
      this.drawCanvas2dRows(frame, effectiveDirty);
    }
    this.updateCursor(frame, wiped);
  }

  private paintAccelerated(frame: CanvasRendererFrame, effectiveDirty: EffectiveDirty): boolean {
    if (!this.accel?.paint(frame.rows, frame.meta.colors)) {
      return false;
    }
    const full = effectiveDirty === 'full';
    this.lastDrawnRows = frame.rows.filter((row) => full || row.dirty).map((row) => row.y);
    return true;
  }

  private drawCanvas2dRows(frame: CanvasRendererFrame, effectiveDirty: EffectiveDirty): void {
    const scrollDelta = frame.scrollDelta ?? 0;
    const wantsBlit = wantsScrollBlit(effectiveDirty, scrollDelta, this.metrics.rows);
    const scrollBlitted = wantsBlit ? this.main.blitRows(scrollDelta, this.metrics) : false;
    const drawAllRows = shouldDrawAllRows(effectiveDirty, wantsBlit, scrollBlitted);
    const dirtyRows = drawAllRows ? frame.rows : frame.rows.filter((row) => row.dirty);

    // 允许字形垂直溢出相邻 cell——兼容带高升部/深降部的「奇怪」Unicode（组合记号、Zalgo、
    // 部分非拉丁文字），它们的墨迹可超出字体度量盒乃至 cell。两点保障：
    // 1) 重绘集扩到脏行上下邻行（±1），邻行溢入本行的墨迹随之恢复；
    // 2) 分两遍——先铺所有目标行背景、再画所有目标行前景。不透明背景全部先于字形落地，
    //    相邻 cell 背景便不会擦掉溢出的字形墨迹。
    // lastDrawnRows 仍只记真正脏的行（邻行重绘属实现细节）。
    const renderRows = expandNeighborRows(frame.rows, dirtyRows, drawAllRows);

    for (const row of renderRows) {
      this.main.drawRowBackground(row, frame.meta.colors, this.metrics);
    }
    for (const row of renderRows) {
      this.main.drawRowForeground(row, frame.meta.colors, this.metrics);
    }

    for (const row of dirtyRows) {
      this.lastDrawnRows.push(row.y);
    }
  }

  // 把上一帧挂起的光标状态落笔。由渲染协调器在流已静默时调用：
  // 此刻 WASM 里的光标就是应用这一帧的最终落点。
  commitCursor(): void {
    this.noteVacatedRow(this.cursorLayer.commit());
  }

  getDebugState(): CanvasRendererDebugState {
    return {
      kind: this.kind,
      backend: this.backend,
      frameCount: this.frameCount,
      lastDrawnRows: [...this.lastDrawnRows],
    };
  }

  dispose(): void {
    this.accelSlot.dispose();
    this.repaint = null;
    this.main.dispose();
    for (const { canvas } of this.auxSurfaces) {
      canvas.remove();
    }
    this.cellStyle.dispose();
    this.drawnSelectionRects = [];
    this.lastFrame = null;
    this.cursorLayer.dispose();
    this.predictionLayer.dispose();
  }

  // 非 'none' 表示触发了 canvas.width/height 赋值（HTML5 标准会 wipe 已绘位图），
  // 调用方需把 dirty 视作 'full' 强制全画以避免空白屏（issue #45 bug 3）。
  private resize(cols: number, rows: number): SurfaceWipe {
    const nextCols = Math.max(1, cols);
    const nextRows = Math.max(1, rows);
    const dpr = Math.max(1, globalThis.devicePixelRatio ?? 1);
    const deviceCellWidth = toDeviceCell(this.cellDimensions.width, dpr);
    const deviceCellHeight = toDeviceCell(this.cellDimensions.height, dpr);
    const current = this.metrics;
    const surface = this.accel?.canvas ?? this.main.canvas;
    const next: GridMetrics = {
      cols: nextCols,
      rows: nextRows,
      dpr,
      deviceCellWidth,
      deviceCellHeight,
    };

    if (
      canvasSurfaceUnchanged(
        {
          cols: current.cols,
          rows: current.rows,
          dpr: current.dpr,
          deviceCellWidth: current.deviceCellWidth,
          deviceCellHeight: current.deviceCellHeight,
          canvasWidth: surface.width,
          canvasHeight: surface.height,
        },
        next
      )
    ) {
      return 'none';
    }

    // 网格与度量都没变、只是主层刚换手（GPU 回退到 2D 后主画布还是 0×0）：只补主层，
    // 不碰辅助层位图，也不重量字体。
    const handoff = this.mainHandoffPending;
    this.mainHandoffPending = false;
    if (handoff && !this.accel && metricsMatch(current, next)) {
      this.sizeMainSurface(
        gridLayerSize(nextCols, nextRows, deviceCellWidth, deviceCellHeight, dpr)
      );
      return 'main';
    }

    // 网格变了：overlay 的 viewport 坐标整体失效，位图随下面的 canvas.width 赋值一起清空。
    const gridChanged =
      current.cols !== 0 && (nextCols !== current.cols || nextRows !== current.rows);
    this.cursorLayer.setMetrics(deviceCellWidth, deviceCellHeight, dpr);
    this.metrics = this.measureMetrics(next);

    const size = gridLayerSize(nextCols, nextRows, deviceCellWidth, deviceCellHeight, dpr);
    this.sizeSurfaces(size);
    this.onSurfaceSize?.(size.cssWidth, size.cssHeight);
    this.syncPredictionMetrics(gridChanged);

    return 'all';
  }

  private measureMetrics({
    cols,
    rows,
    dpr,
    deviceCellWidth,
    deviceCellHeight,
  }: GridMetrics): MainLayerMetrics {
    const deviceFontSize = this.fontSize * dpr;
    this.cellStyle.resetFonts(deviceFontSize);
    // 量真实字体度量（含升/降部的字形盒），把字形盒整体在 cell 内垂直居中（见 resolveGlyphBox）。
    const context = this.main.context;
    context.font = this.cellStyle.regularFont();
    const fontMetrics = context.measureText('Mg|qyÅ');
    const maxTextRun = measureMaxTextRun(
      (text) => context.measureText(text).width,
      cols,
      deviceCellWidth
    );
    const glyphBox = resolveGlyphBox(fontMetrics, deviceFontSize, deviceCellHeight);
    return {
      cols,
      rows,
      dpr,
      deviceCellWidth,
      deviceCellHeight,
      deviceFontSize,
      textTopGap: glyphBox.textTopGap,
      textBaselineY: glyphBox.textBaselineY,
      glyphBoxHeight: glyphBox.glyphBoxHeight,
      maxTextRun,
    };
  }

  private sizeSurfaces(size: LayerSurfaceSize): void {
    sizeLayerSurfaces(this.auxSurfaces, size);
    this.linkLayerWipes += 1;
    this.sizeMainSurface(size);
  }

  private sizeMainSurface(size: LayerSurfaceSize): void {
    if (this.accel) {
      this.accel.resize(size, this.metrics);
      return;
    }
    sizeLayerSurfaces([this.main.surface], size);
    this.main.resetStateCache();
  }

  private syncPredictionMetrics(gridChanged: boolean): void {
    const { cols, rows, deviceCellWidth, deviceCellHeight, dpr } = this.metrics;
    this.predictionLayer.setMetrics({
      cols,
      rows,
      deviceCellWidth,
      deviceCellHeight,
      textTopGap: this.metrics.textTopGap,
      textBaselineY: this.metrics.textBaselineY,
      glyphBoxHeight: this.metrics.glyphBoxHeight,
      dpr,
      font: this.cellStyle.regularFont(),
    });
    if (gridChanged) {
      this.predictionLayer.discard();
      this.cursorLayer.discardOverride();
    }
  }

  // 预测回显 overlay：只画在独立的 prediction 层，光标层同步改到 overlay.cursor 落笔；
  // null 清除并让光标回到真实位置。内容未变时整体跳过。
  setPredictionOverlay(overlay: PredictionOverlay | null): void {
    if (overlay) {
      this.ensurePredictionSurface();
    }
    const palette = this.lastFrame ? this.predictionPalette(this.lastFrame.meta.colors) : null;
    this.predictionLayer.setOverlay(overlay, palette);
    const cursor = overlay?.cursor ?? null;
    const override = cursor && this.predictionLayer.containsCell(cursor) ? cursor : null;
    this.noteVacatedRow(this.cursorLayer.setOverride(override));
  }

  private ensurePredictionSurface(): void {
    if (this.predictionLayer.attached) {
      return;
    }
    const surface = createLayerSurface(
      this.screenElement,
      'prediction',
      this.selectionSurface.canvas
    );
    this.auxSurfaces.push(surface);
    this.predictionLayer.attach(surface);
    const { cols, rows, deviceCellWidth, deviceCellHeight, dpr } = this.metrics;
    if (cols > 0) {
      sizeLayerSurfaces(
        [surface],
        gridLayerSize(cols, rows, deviceCellWidth, deviceCellHeight, dpr)
      );
    }
  }

  private predictionPalette(colors: GhosttyRenderSnapshotMeta['colors']): PredictionPalette {
    return {
      background: this.cellStyle.toCss(colors.background),
      foreground: this.cellStyle.toCss(colors.foreground),
    };
  }

  get linkLayerGeneration(): number {
    return this.linkLayerWipes;
  }

  // 链接虚线下划线层：独立 canvas，与主画布的按行局部重绘互不干扰。
  // 每次全量重画（段数少、开销可忽略）；只在已画段集合变化时由 TerminalLinkOverlay 调用。
  drawLinkUnderlines(segments: LinkUnderlineSegment[]): void {
    const { canvas, context } = this.linkSurface;
    context.clearRect(0, 0, canvas.width, canvas.height);
    drawLinkUnderlineSegments(context, segments, this.theme.foreground, {
      dpr: this.metrics.dpr,
      deviceCellWidth: this.metrics.deviceCellWidth,
      deviceCellHeight: this.metrics.deviceCellHeight,
      textTopGap: this.metrics.textTopGap,
      glyphBoxHeight: this.metrics.glyphBoxHeight,
    });
  }

  clearLinkUnderlines(): void {
    const { canvas, context } = this.linkSurface;
    context.clearRect(0, 0, canvas.width, canvas.height);
  }

  // 只重画选区层：拖拽期间的唯一变化就是选区矩形，主画布/光标层一个像素都不用碰。
  // 例外：拖拽期间 dpr / cell 尺寸可能已变（浏览器缩放、换屏），而网格未变时不会有新帧
  // 进来，此时位图尺寸整体过期，只补选区层会按旧网格落笔——退回用上一帧数据整帧重画。
  drawSelectionOnly(rects: GhosttySelectionRect[], color: string): void {
    const frame = this.lastFrame;
    if (frame && this.layoutStale()) {
      // 网格已换算，挂起的光标状态也按新几何立刻落笔，否则光标停在旧网格的坐标上。
      this.render({
        ...frame,
        selectionRects: rects,
        selectionColor: color,
        forceFull: true,
        cursorSettled: true,
      });
      return;
    }

    this.drawSelection(rects, color, false);
  }

  private layoutStale(): boolean {
    const dpr = Math.max(1, globalThis.devicePixelRatio ?? 1);
    const { cols, rows, deviceCellWidth, deviceCellHeight } = this.metrics;
    const surface = this.accel?.canvas ?? this.main.canvas;
    return (
      this.metrics.dpr !== dpr ||
      deviceCellWidth !== toDeviceCell(this.cellDimensions.width, dpr) ||
      deviceCellHeight !== toDeviceCell(this.cellDimensions.height, dpr) ||
      surface.width !== cols * deviceCellWidth ||
      surface.height !== rows * deviceCellHeight
    );
  }

  // 选区层与主画布的按行重绘互不相干：只在选区矩形集、选区色或画布尺寸变化时重画，
  // 没有选区的常态帧（绝大多数）完全不碰这一层。
  private drawSelection(rects: GhosttySelectionRect[], color: string, wiped: boolean): void {
    if (
      !wiped &&
      color === this.drawnSelectionColor &&
      sameSelectionRects(rects, this.drawnSelectionRects)
    ) {
      return;
    }

    this.drawnSelectionRects = rects.map((rect) => ({ ...rect }));
    this.drawnSelectionColor = color;
    const { deviceCellWidth, deviceCellHeight } = this.metrics;
    paintCellRects(this.selectionSurface, rects, color, deviceCellWidth, deviceCellHeight);
  }

  // 光标层的每帧入口：解析光标色后交给 CursorLayer（落定语义见该模块注释）。
  // 光标色取自 ghostty render state（colors.cursor 缺省时回落到 colors.foreground），
  // 不读 this.theme——主题切换由 WASM 侧 setTerminalTheme 反映到 render state。
  private updateCursor(frame: CanvasRendererFrame, wiped: boolean): void {
    const cssColor = this.cellStyle.toCss(frame.meta.colors.cursor ?? frame.meta.colors.foreground);
    this.noteVacatedRow(
      this.cursorLayer.update(frame.meta.cursor, cssColor, wiped, frame.cursorSettled !== false)
    );
  }

  // 光标离开的旧行要计入 lastDrawnRows，供调试/测试观察重绘范围。
  private noteVacatedRow(row: number | null): void {
    if (row !== null) {
      this.lastDrawnRows.push(row);
    }
  }
}

export type {
  CanvasRendererDebugState,
  CanvasRendererFrame,
  CanvasRendererOptions,
  LinkUnderlineSegment,
};

type GridMetrics = Pick<
  MainLayerMetrics,
  'cols' | 'rows' | 'dpr' | 'deviceCellWidth' | 'deviceCellHeight'
>;

function metricsMatch(current: MainLayerMetrics, next: GridMetrics): boolean {
  return (
    current.cols === next.cols &&
    current.rows === next.rows &&
    current.dpr === next.dpr &&
    current.deviceCellWidth === next.deviceCellWidth &&
    current.deviceCellHeight === next.deviceCellHeight
  );
}
