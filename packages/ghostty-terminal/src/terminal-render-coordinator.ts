import type { CanvasRenderer } from './canvas-renderer';
import type { FileLinkContext } from './file-path';
import type { GhosttyBindings } from './ghostty-wasm';
import {
  type GhosttyRenderStateResources,
  iterateRows,
  readRenderSnapshotMeta,
  updateRenderState,
} from './render-state';
import {
  EMPTY_SELECTION_LINE_MODEL,
  type SelectionLineModel,
  type SelectionPoint,
  buildLineModel,
} from './selection-model';
import { normalizeVisibleLines } from './terminal-buffer';
import { DEFAULT_ROWS, GHOSTTY_MODE_SYNCHRONIZED_OUTPUT } from './terminal-constants';
import type { TerminalScrollbarState } from './terminal-dom';
import { TerminalLinkOverlay } from './terminal-link-overlay';
import { type LinkViewState, TerminalLinkResolver } from './terminal-link-resolver';
import type { TerminalLinkHit } from './terminal-pointer';
import { TerminalRenderLoop } from './terminal-render-loop';
import type {
  GhosttyCellDimensions,
  GhosttyRenderCell,
  GhosttyRenderCursor,
  GhosttyRenderRow,
  GhosttySelectionRect,
  GhosttyTheme,
} from './types';

// 输出静默达到此值即认为应用这一帧已写完，光标当帧落笔。一次重绘拆成的多个分片（websocket /
// tmux %output）通常在几毫秒内相继到达，而 rAF 相对到达时刻的相位是随机的：阈值必须盖住分片
// 间隔，否则落在两片之间的那次 rAF 会把笔尖当落点。未达阈值的帧由下一帧（无新输出时）补落笔，
// 交互回显最多晚一帧。
const CURSOR_QUIET_MS = 8;
const LINE_CACHE_MIN_LIMIT = 2000;
const LINE_CACHE_VIEWPORT_MULTIPLIER = 20;
// 光标落定的兜底上限：应用持续不停地写（流永不静默）时，最多把光标压这么久就按当刻状态落笔。
const CURSOR_SETTLE_MAX_MS = 250;

// 一帧渲染产出的、宿主需要同步的外部状态。
export type RenderSnapshot = {
  cols: number;
  rows: number;
  scrollbar: TerminalScrollbarState;
  visibleLines: string[];
  selectionText: string | null;
};

export type RenderCoordinatorHost = {
  cellDimensions(): GhosttyCellDimensions;
  screenBounds(): { left: number; top: number } | null;
  viewportCols(): number;
  viewportRows(): number;
  selectionRects(offset: number, rows: number): GhosttySelectionRect[];
  selectionText(): string | null;
  selectionColor(): string;
  fileLinkContext(): FileLinkContext | null;
  onSnapshot(snapshot: RenderSnapshot): void;
  onSelectionText(text: string | null): void;
};

// 渲染编排：拉取 WASM 快照 → 维护绝对行号的行模型缓存 → 交给 CanvasRenderer 出帧；链接工作见 TerminalLinkOverlay。
export class TerminalRenderCoordinator {
  private renderer: CanvasRenderer | null = null;
  private readonly lineCache = new Map<number, SelectionLineModel>();
  private lineCacheLimit = LINE_CACHE_MIN_LIMIT;
  // 行模型按 cells 数组身份缓存：render-state 对未变的行复用同一数组，只为变化的行重建。
  private readonly lineModelByCells = new WeakMap<GhosttyRenderCell[], SelectionLineModel>();
  private readonly links: TerminalLinkResolver;
  private readonly linkOverlay: TerminalLinkOverlay;
  private readonly loop = new TerminalRenderLoop(() => {
    this.renderNow();
  });
  private selectionFrame: number | null = null;
  // 自上一帧渲染以来是否有应用输出写入。两个消费者语义不同，必须分开持有：
  // cursorPendingOutput——这一帧可能落在应用整屏重绘中途，光标不落笔
  // （见 scheduleFromOutput / CanvasRendererFrame.cursorSettled）；
  // rowsPendingOutput——行模型可能已被这批输出改写，位移复用不能启用。
  // forceFullRepaint 只解除前者：若连后者一起清，位移复用会把同一批输出里的原位
  // 重画整批丢弃并消费掉行脏位，屏幕永久卡在上一帧（Claude Code 输入框「变绿」）。
  private cursorPendingOutput = false;
  private rowsPendingOutput = false;
  private outputFrameEnded = false;
  private lastOutputAt = Number.NEGATIVE_INFINITY;
  private cursorSettleFrame: number | null = null;
  private cursorDeferredSince: number | null = null;
  // 内核不支持 DECSET 2026 时查询会抛错：记住一次就不再试探。
  private synchronizedOutputSupported = true;
  private renderSuspended = false;
  private viewportOffset = 0;
  private viewportRows = DEFAULT_ROWS;
  private renderedRows: GhosttyRenderRow[] = [];
  private rowShiftInvalidated = false;
  private selectionActive = false;
  // 每帧缓存的光标快照，供 getCursorViewportRect / IME 定位读取，避免重复消费 dirty。
  private lastCursor: GhosttyRenderCursor | null = null;

  constructor(
    private readonly bindings: GhosttyBindings,
    private readonly terminalHandle: number,
    private readonly renderState: GhosttyRenderStateResources,
    private readonly host: RenderCoordinatorHost
  ) {
    this.links = new TerminalLinkResolver(bindings, terminalHandle);
    this.linkOverlay = new TerminalLinkOverlay(this.links, {
      target: () => this.renderer,
      view: () => this.linkView(),
      lastOutputAt: () => this.lastOutputAt,
      requestRender: () => this.loop.schedule(),
    });
  }

  attach(renderer: CanvasRenderer): void {
    this.renderer = renderer;
    renderer.setRepaintHandler?.((urgent) =>
      urgent ? this.forceFullRepaint() : this.requestFullRepaint()
    );
  }

  get cursor(): GhosttyRenderCursor | null {
    return this.lastCursor;
  }

  get rendererKind(): string {
    return this.renderer?.kind ?? 'unknown';
  }

  // 最近一帧的视口几何：命中测试与 e2e 诊断（apps/fe/tests 的 readTerminalInternals）读它。
  get lastViewportRows(): number {
    return this.viewportRows;
  }

  get lastRenderedRows(): GhosttyRenderRow[] {
    return this.renderedRows;
  }

  schedule(): void {
    this.loop.schedule();
  }

  // frameEnded：这批输出以 ESU（DECRST 2026）收尾，应用这一帧已经写完。
  noteOutput(frameEnded = false): void {
    this.cursorPendingOutput = true;
    this.rowsPendingOutput = true;
    this.outputFrameEnded = frameEnded;
    this.lastOutputAt = performance.now();
  }

  // 由应用输出（write）触发的渲染。与 schedule() 的唯一区别是标记「这一帧可能是中间态」：
  // 一次整屏重绘的字节常分多个 write 到达（websocket / tmux %output 的分片），rAF 到点
  // 就画会把笔尖当刻所在当成光标落点，于是光标在「刚写完的字符后面那一格」与应用真正的
  // 落点之间按输出频率来回跳（用户看到的疯狂闪烁）。
  scheduleFromOutput(): void {
    this.noteOutput();
    this.loop.schedule();
  }

  setRenderSuspended(suspended: boolean): void {
    if (this.renderSuspended === suspended) {
      return;
    }

    this.renderSuspended = suspended;
    this.loop.setRenderSuspended(suspended);
    this.renderer?.setSuspended?.(suspended);
    if (suspended) {
      this.cancelSelectionRepaint();
      this.cancelCursorSettle();
      this.linkOverlay.cancel();
      return;
    }

    this.forceFullRepaint();
  }

  // 选区拖拽专用：本帧只有选区矩形变了，复用上一次全渲染留下的 renderedRows / lineCache
  // 重画选区层，不碰 WASM，也不重扫任何 cell；每帧最多一次。
  scheduleSelectionRepaint(): void {
    if (this.renderSuspended || this.selectionFrame !== null) {
      return;
    }

    this.selectionFrame = requestAnimationFrame(() => {
      this.selectionFrame = null;
      const renderer = this.renderer;
      if (!renderer) {
        return;
      }

      renderer.drawSelectionOnly(
        this.host.selectionRects(this.viewportOffset, this.viewportRows),
        this.host.selectionColor()
      );
      this.host.onSelectionText(this.host.selectionText());
    });
  }

  // 标记本次渲染必须全画并立即同步执行（不等 rAF）：DOM 重插入或容器尺寸变化后
  // canvas 位图可能已被清空，但内核未必同步报 dirty='full'（issue #45 bug 3）。
  forceFullRepaint(): void {
    this.loop.requestFullRepaint();
    if (this.renderSuspended) {
      return;
    }
    // 显式的「立刻把真实状态画出来」请求（DOM 重插入、tab 切回、history 注入）：
    // 光标也必须按当刻状态落笔，不能继续挂起。
    this.cursorPendingOutput = false;
    this.renderNow();
  }

  // 屏上内容过期但仍可读（字体到达）：下一帧全画。同步输出（BSU）期间只留标记，由 ESU 那次
  // 写入排的帧（或兜底帧）一并全画，不把半帧刷上屏。
  requestFullRepaint(): void {
    this.loop.markFullRepaint();
    if (!this.renderSuspended && !this.synchronizedOutputActive()) {
      this.loop.schedule();
    }
  }

  private synchronizedOutputActive(): boolean {
    if (!this.synchronizedOutputSupported) {
      return false;
    }
    try {
      return this.bindings.isTerminalModeEnabled(
        this.terminalHandle,
        GHOSTTY_MODE_SYNCHRONIZED_OUTPUT
      );
    } catch {
      this.synchronizedOutputSupported = false;
      return false;
    }
  }

  cancelPending(): void {
    this.loop.cancelPending();
    this.cancelSelectionRepaint();
    this.cancelCursorSettle();
  }

  get predictionTarget(): Pick<CanvasRenderer, 'setPredictionOverlay'> | null {
    return this.renderer;
  }

  setTheme(theme: GhosttyTheme): void {
    this.renderer?.setTheme(theme);
    this.loop.schedule();
  }

  // resize / reset 会重排软换行与 scrollback 行号，按绝对行号缓存的行模型全部作废。
  invalidateLines(): void {
    this.lineCache.clear();
    this.rowShiftInvalidated = true;
    this.selectionActive = false;
    this.linkOverlay.cancel();
  }

  getLineModel(line: number): SelectionLineModel {
    const visibleRow = this.renderedRows[line - this.viewportOffset];
    if (visibleRow) {
      return this.cacheLineModel(line, this.lineModelFor(visibleRow));
    }

    const cached = this.lineCache.get(line);
    if (cached) {
      this.lineCache.delete(line);
      this.lineCache.set(line, cached);
      return cached;
    }

    return EMPTY_SELECTION_LINE_MODEL;
  }

  hitTest(clientX: number, clientY: number): SelectionPoint | null {
    const rect = this.host.screenBounds();
    if (!rect) {
      return null;
    }

    const { width, height } = this.host.cellDimensions();
    if (width <= 0 || height <= 0) {
      return null;
    }

    const maxCol = Math.max(this.host.viewportCols() - 1, 0);
    const maxRow = Math.max(this.viewportRows - 1, 0);
    const col = Math.max(0, Math.min(maxCol, Math.floor((clientX - rect.left) / width)));
    const row = Math.max(0, Math.min(maxRow, Math.floor((clientY - rect.top) / height)));

    return { line: this.viewportOffset + row, col };
  }

  linkAt(clientX: number, clientY: number): TerminalLinkHit | null {
    this.linkOverlay.noteHover();
    let point = this.hitTest(clientX, clientY);
    if (!point) {
      return null;
    }
    let view = this.linkView();
    // 指针下的 OSC 8 行还没读到 URI、内核又有未渲染的变更（触屏轻点没有前置悬停，持续输出时
    // 预热窗口外的帧不预热）：先把这一帧画出来，再按刚画上屏的内容命中。同步输出期间不提前出帧。
    if (
      !view.synced &&
      this.links.hasUnresolved(view, point.line) &&
      !this.synchronizedOutputActive()
    ) {
      this.renderNow();
      point = this.hitTest(clientX, clientY);
      if (!point) {
        return null;
      }
      view = this.linkView();
    }
    this.links.warm(view);
    return this.links.hitAt(point, view);
  }

  // rowsPendingOutput / rowShiftInvalidated 同时为 false 即内核网格与 renderedRows 一致。
  private linkView(): LinkViewState {
    return {
      rows: this.renderedRows,
      offset: this.viewportOffset,
      viewportRows: this.viewportRows,
      synced: !this.rowsPendingOutput && !this.rowShiftInvalidated,
      getLineModel: (line) => this.getLineModel(line),
      fileLinkContext: this.host.fileLinkContext(),
    };
  }

  scheduleLinkOverlayUpdate(): void {
    if (this.renderSuspended) {
      return;
    }
    this.linkOverlay.schedule();
  }

  cancelLinkOverlay(): void {
    this.linkOverlay.cancel();
    this.links.clearMatches();
  }

  renderNow(): void {
    const renderer = this.rendererForPaint();
    if (!renderer) {
      return;
    }

    // 全渲染本身会重画选区层，排队中的选区帧就是多余的。
    this.cancelSelectionRepaint();

    // 本帧若被 forceFullRepaint 标记，传给 renderer 让它绕过 dirty='clean' 早退
    //（issue #45 bug 3）。
    const forceFull = this.loop.consumeForceFull();

    const scrollbar = this.bindings.readScrollbar(this.terminalHandle);
    const fallbackRows = Math.max(1, scrollbar.len || this.host.viewportRows());
    const scrollDelta =
      this.rowsPendingOutput || this.rowShiftInvalidated
        ? 0
        : scrollbar.offset - this.viewportOffset;

    updateRenderState(this.renderState, this.terminalHandle);
    // 先取行、再取 meta：render-state 会在完整迭代结束后按逐 cell 比对把内核恒报的
    // dirty='full' 降级成 'partial'/'clean'，meta 必须在那之后读才拿得到降级结果。
    const rows = Array.from(iterateRows(this.renderState, scrollDelta));
    const meta = readRenderSnapshotMeta(this.renderState);
    this.rowShiftInvalidated = false;
    this.rowsPendingOutput = false;

    this.lastCursor = meta.cursor;
    this.viewportOffset = scrollbar.offset;
    this.viewportRows = Math.max(2, meta.rows || fallbackRows);
    this.renderedRows = rows;
    this.linkOverlay.afterRows(this.linkView());
    const boundedLineCacheLimit = Math.max(
      LINE_CACHE_MIN_LIMIT,
      this.viewportRows * LINE_CACHE_VIEWPORT_MULTIPLIER
    );
    this.lineCacheLimit = this.selectionActive
      ? Math.max(boundedLineCacheLimit, scrollbar.total)
      : boundedLineCacheLimit;
    this.trimLineCache();
    if (this.selectionActive) {
      this.cacheVisibleLineModels(rows, scrollbar.offset);
    }

    const selectionRects = this.host.selectionRects(this.viewportOffset, this.viewportRows);
    const selectionText = this.host.selectionText();
    const selectionActive = selectionText !== null || selectionRects.length > 0;
    if (selectionActive && !this.selectionActive) {
      this.cacheVisibleLineModels(rows, scrollbar.offset);
    }
    this.selectionActive = selectionActive;
    this.lineCacheLimit = selectionActive
      ? Math.max(boundedLineCacheLimit, scrollbar.total)
      : boundedLineCacheLimit;
    this.trimLineCache();
    const cursorSettled = this.consumeCursorSettled();

    renderer.render({
      meta,
      rows,
      cellDimensions: this.host.cellDimensions(),
      selectionRects,
      selectionColor: this.host.selectionColor(),
      forceFull,
      cursorSettled,
      scrollDelta: this.renderState.appliedScrollDelta,
    });

    if (!cursorSettled) {
      this.scheduleCursorSettle();
    }

    this.host.onSnapshot({
      cols: Math.max(2, meta.cols),
      rows: this.viewportRows,
      scrollbar,
      visibleLines: normalizeVisibleLines(rows, this.viewportRows),
      selectionText,
    });

    // onSnapshot 可能同步挂起渲染或销毁本实例：此时不得把刚取消的链接重算再排起来。
    if (this.rendererForPaint() !== renderer) {
      return;
    }
    this.linkOverlay.afterRender(scrollbar.offset, rows);
  }

  // 这一帧的光标状态是否可信：非输出触发的帧（主题/尺寸/滚动/强制全画）恒可信；
  // 输出触发的帧在输出以 ESU 收尾或已静默 CURSOR_QUIET_MS 时当帧可信，
  // 否则挂起到下一帧，被压过头（CURSOR_SETTLE_MAX_MS）时兜底放行。
  private consumeCursorSettled(): boolean {
    const fromOutput = this.cursorPendingOutput;
    this.cursorPendingOutput = false;
    if (
      !fromOutput ||
      this.outputFrameEnded ||
      performance.now() - this.lastOutputAt >= CURSOR_QUIET_MS
    ) {
      this.cursorDeferredSince = null;
      return true;
    }

    const now = performance.now();
    if (this.cursorDeferredSince === null) {
      this.cursorDeferredSince = now;
      return false;
    }

    if (now - this.cursorDeferredSince < CURSOR_SETTLE_MAX_MS) {
      return false;
    }

    this.cursorDeferredSince = null;
    return true;
  }

  // 下一帧若仍无新输出，说明应用这一帧写完了，把挂起的光标状态落笔；
  // 有新输出则什么都不做——那次 write 已经排了新的渲染帧，落定判定重新来过。
  private scheduleCursorSettle(): void {
    if (this.renderSuspended || this.cursorSettleFrame !== null) {
      return;
    }

    this.cursorSettleFrame = requestAnimationFrame(() => {
      this.cursorSettleFrame = null;
      if (this.cursorPendingOutput) {
        return;
      }

      this.cursorDeferredSince = null;
      this.renderer?.commitCursor();
    });
  }

  private cancelCursorSettle(): void {
    if (this.cursorSettleFrame === null) {
      return;
    }

    cancelAnimationFrame(this.cursorSettleFrame);
    this.cursorSettleFrame = null;
  }

  dispose(): void {
    this.cancelPending();
    this.renderer?.dispose();
    this.renderer = null;
    this.lineCache.clear();
    this.renderedRows = [];
    this.linkOverlay.cancel();
    this.links.dispose();
  }

  private cancelSelectionRepaint(): void {
    if (this.selectionFrame === null) {
      return;
    }

    cancelAnimationFrame(this.selectionFrame);
    this.selectionFrame = null;
  }

  private rendererForPaint(): CanvasRenderer | null {
    return this.renderSuspended ? null : this.renderer;
  }

  private lineModelFor(row: GhosttyRenderRow): SelectionLineModel {
    const cached = this.lineModelByCells.get(row.cells);
    if (cached && cached.wrappedToNext === row.wrap) {
      return cached;
    }

    const model = buildLineModel(row.cells, row.wrap);
    this.lineModelByCells.set(row.cells, model);
    return model;
  }

  private cacheLineModel(line: number, model: SelectionLineModel): SelectionLineModel {
    this.lineCache.delete(line);
    this.lineCache.set(line, model);
    this.trimLineCache();
    return model;
  }

  private cacheVisibleLineModels(rows: GhosttyRenderRow[], offset: number): void {
    for (const row of rows) {
      this.cacheLineModel(offset + row.y, this.lineModelFor(row));
    }
  }

  private trimLineCache(): void {
    while (this.lineCache.size > this.lineCacheLimit) {
      const oldest = this.lineCache.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.lineCache.delete(oldest);
    }
  }
}
