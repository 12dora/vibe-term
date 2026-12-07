import { drawBlockElement, drawCellDecorations } from './canvas-block-elements';
import {
  type CellStyleResolver,
  blockElementCodepoint,
  cellBackgroundColor,
  hasDecorations,
  hasVisibleGlyph,
  isSpacerCell,
} from './canvas-cell-style';
import type { LayerSurface } from './canvas-layer-surface';
import { copyCanvasCssBox } from './canvas-renderer-metrics';
import { ScratchSurfacePool } from './canvas-scratch-pool';
import type { GhosttyRenderCell, GhosttyRenderRow, GhosttyRenderSnapshotMeta } from './types';

type SnapshotColors = GhosttyRenderSnapshotMeta['colors'];

// 主层绘制所需的设备像素几何，随 resize 一并刷新。
// 设备像素整数 cell。所有绘制坐标必须落在整数物理像素上：相邻 fillRect 在
// 小数边界各自抗锯齿半覆盖，叠加后边界像素覆盖不满，会在大面积色块中透出
// 底色形成横竖细线。
// 字号（fontSize×dpr），及由「真实字体度量」算出的垂直定位：用 em-box=fontSize 当字形盒
// 会忽略实际 ascent/descent，降部溢出 cell 被逐行 clearRect 擦掉（f/y/g 掐尾）。改用
// measureText 的 fontBoundingBox 把字形盒在 cell 内垂直居中。随 cell/dpr 在 resize() 内一并刷新。
export type MainLayerMetrics = {
  cols: number;
  rows: number;
  dpr: number;
  deviceCellWidth: number;
  deviceCellHeight: number;
  deviceFontSize: number;
  textTopGap: number;
  textBaselineY: number;
  glyphBoxHeight: number;
  maxTextRun: number;
};

/** Canvas 2D 主层：按行 fillText / fillRect，滚动走 ping-pong blit。WebGL 不可用或失效时的绘制路径。 */
export class Canvas2DMainLayer {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  private assignedFillStyle: string | null = null;
  private assignedFont: string | null = null;
  // 每个渲染器独占的 blit 中转画布池（见 canvas-scratch-pool.ts）。
  private readonly scratchPool = new ScratchSurfacePool();

  constructor(
    surface: LayerSurface,
    private readonly cellStyle: CellStyleResolver
  ) {
    this.canvas = surface.canvas;
    this.context = surface.context;
  }

  get surface(): LayerSurface {
    return { canvas: this.canvas, context: this.context };
  }

  /** canvas.width 赋值会重置上下文状态，已设置的样式缓存随之失效。 */
  resetStateCache(): void {
    this.assignedFillStyle = null;
    this.assignedFont = null;
  }

  /** GPU 主层接管期间不再 blit：停放的中转位图立即归还，不等空闲计时器。 */
  releaseScratch(): void {
    this.scratchPool.release();
  }

  dispose(): void {
    // 停放的中转画布此刻是本实例交换出来的旧主画布，随本实例一起释放；canvas 则可能是
    // 当初分配的那张 scratch（ping-pong 后二者身份互换）。
    this.scratchPool.release();
    this.canvas.remove();
    this.resetStateCache();
  }

  // 背景遍：清本行带、铺默认底色、逐 cell 铺非默认底色。不画任何字形。
  drawRowBackground(
    row: GhosttyRenderRow,
    colors: SnapshotColors,
    metrics: MainLayerMetrics
  ): void {
    const { deviceCellWidth, deviceCellHeight } = metrics;
    const y = row.y * deviceCellHeight;
    const width = metrics.cols * deviceCellWidth;
    const defaultBackground = this.cellStyle.toCss(colors.background);

    this.context.clearRect(0, y, width, deviceCellHeight);
    this.setFillStyle(defaultBackground);
    this.context.fillRect(0, y, width, deviceCellHeight);

    for (let index = 0; index < row.cells.length; index += 1) {
      const cell = row.cells[index];
      if (isSpacerCell(cell)) {
        continue;
      }

      const bg = cellBackgroundColor(cell, colors);
      if (
        bg.r === colors.background.r &&
        bg.g === colors.background.g &&
        bg.b === colors.background.b
      ) {
        continue;
      }
      const css = this.cellStyle.toCss(bg);
      const batched = canBatchBackground(cell);
      const end = batched ? this.backgroundRunEnd(row, index, css, colors) : index + 1;
      this.setFillStyle(css);
      this.context.fillRect(
        cell.x * deviceCellWidth,
        y,
        batched ? (end - index) * deviceCellWidth : cellDeviceWidth(cell, deviceCellWidth),
        deviceCellHeight
      );
      index = end - 1;
    }
  }

  // 自 start 起向右延伸与该格同色且 x 连续的可合并背景格，返回终点（不含）。
  private backgroundRunEnd(
    row: GhosttyRenderRow,
    start: number,
    css: string,
    colors: SnapshotColors
  ): number {
    const first = row.cells[start];
    let end = start + 1;
    while (end < row.cells.length) {
      const next = row.cells[end];
      if (
        !canBatchBackground(next) ||
        next.x !== first.x + (end - start) ||
        this.cellStyle.toCss(cellBackgroundColor(next, colors)) !== css
      ) {
        break;
      }
      end += 1;
    }
    return end;
  }

  // 前景遍：逐 cell 画字形/块元素/装饰线。在所有行背景铺完后调用，故字形可越界相邻 cell
  // 而不被邻 cell 的不透明背景擦掉（允许「奇怪」Unicode 的升/降部溢出）。
  drawRowForeground(
    row: GhosttyRenderRow,
    colors: SnapshotColors,
    metrics: MainLayerMetrics
  ): void {
    const { deviceCellWidth } = metrics;
    const y = row.y * metrics.deviceCellHeight;
    const lineThickness = Math.max(1, Math.round(metrics.dpr));

    for (let index = 0; index < row.cells.length; index += 1) {
      const cell = row.cells[index];
      if (!hasVisibleGlyph(cell)) {
        continue;
      }

      const x = cell.x * deviceCellWidth;
      const cellWidth = cellDeviceWidth(cell, deviceCellWidth);

      const fillStyle = this.cellStyle.foregroundCss(cell, colors);
      if (canBatchGlyph(cell)) {
        const font = this.cellStyle.resolveFont(cell.style);
        let text = cell.text;
        let end = index + 1;
        while (end < row.cells.length) {
          const next = row.cells[end];
          if (
            end - index >= metrics.maxTextRun ||
            !canBatchGlyph(next) ||
            next.x !== cell.x + (end - index) ||
            this.cellStyle.foregroundCss(next, colors) !== fillStyle ||
            this.cellStyle.resolveFont(next.style) !== font
          ) {
            break;
          }
          text += next.text || ' ';
          end += 1;
        }
        this.setFillStyle(fillStyle);
        this.setFont(font);
        this.context.fillText(text, x, y + metrics.textBaselineY);
        index = end - 1;
        continue;
      }

      this.setFillStyle(fillStyle);
      this.drawCellGlyph(cell, x, y, cellWidth, metrics);
      drawCellDecorations(this.context, cell.style, x, y, cellWidth, {
        cellHeight: metrics.deviceCellHeight,
        textTopGap: metrics.textTopGap,
        glyphBoxHeight: metrics.glyphBoxHeight,
        lineThickness,
      });
    }
  }

  // fillStyle 由调用方设好。块元素（▀▄█▌▐░▒▓ 等）不能交给字体：字形最多覆盖 1em，
  // 而 cell 高为 1.2em，行列间会留缝（logo/色块图中的明显间隙），必须按 cell 精确自绘。
  private drawCellGlyph(
    cell: GhosttyRenderCell,
    x: number,
    y: number,
    cellWidth: number,
    metrics: MainLayerMetrics
  ): void {
    const blockCodepoint = blockElementCodepoint(cell);
    if (blockCodepoint >= 0) {
      drawBlockElement(this.context, blockCodepoint, x, y, cellWidth, metrics.deviceCellHeight);
      return;
    }

    this.setFont(this.cellStyle.resolveFont(cell.style));
    this.context.fillText(cell.text, x, y + metrics.textBaselineY);
  }

  blitRows(scrollDelta: number, metrics: MainLayerMetrics): boolean {
    if (typeof this.context.drawImage !== 'function') {
      return false;
    }

    const { deviceCellHeight } = metrics;
    const shiftedRows = Math.abs(scrollDelta);
    const retainedHeight = (metrics.rows - shiftedRows) * deviceCellHeight;
    if (retainedHeight <= 0) {
      return false;
    }

    const parent = this.canvas.parentElement;
    if (!parent) {
      return false;
    }

    const scratch = this.scratchPool.acquire(this.canvas.ownerDocument);
    const width = this.canvas.width;
    if (scratch.canvas.width !== width || scratch.canvas.height !== this.canvas.height) {
      scratch.canvas.width = width;
      scratch.canvas.height = this.canvas.height;
    }
    if (scratch.canvas.parentElement !== parent) {
      parent.insertBefore(scratch.canvas, this.canvas);
    }

    copyCanvasCssBox(this.canvas.style, scratch.canvas.style);
    scratch.context.setTransform(1, 0, 0, 1, 0, 0);
    scratch.context.textBaseline = 'alphabetic';
    scratch.context.imageSmoothingEnabled = false;

    const sourceY = scrollDelta > 0 ? shiftedRows * deviceCellHeight : 0;
    const destinationY = scrollDelta > 0 ? 0 : shiftedRows * deviceCellHeight;
    scratch.context.globalCompositeOperation = 'copy';
    scratch.context.drawImage(
      this.canvas,
      0,
      sourceY,
      width,
      retainedHeight,
      0,
      destinationY,
      width,
      retainedHeight
    );
    scratch.context.globalCompositeOperation = 'source-over';

    const previousCanvas = this.canvas;
    const previousContext = this.context;
    previousCanvas.dataset.layer = 'scratch';
    previousCanvas.style.opacity = '0';
    scratch.canvas.dataset.layer = 'main';
    scratch.canvas.style.opacity = '1';
    this.canvas = scratch.canvas;
    this.context = scratch.context;
    // 让位的旧主画布成为本实例新的中转画布，池里始终只有一张全尺寸位图。
    this.scratchPool.park({ canvas: previousCanvas, context: previousContext });
    this.resetStateCache();
    return true;
  }

  private setFillStyle(fillStyle: string): void {
    if (this.assignedFillStyle === fillStyle) {
      return;
    }
    this.context.fillStyle = fillStyle;
    this.assignedFillStyle = fillStyle;
  }

  private setFont(font: string): void {
    if (this.assignedFont === font) {
      return;
    }
    this.context.font = font;
    this.assignedFont = font;
  }
}

export function cellDeviceWidth(cell: GhosttyRenderCell, deviceCellWidth: number): number {
  return cell.widthKind === 'wide' ? deviceCellWidth * 2 : deviceCellWidth;
}

export function canBatchBackground(cell: GhosttyRenderCell): boolean {
  return (
    cell.widthKind === 'narrow' && blockElementCodepoint(cell) < 0 && !hasDecorations(cell.style)
  );
}

export function canBatchGlyph(cell: GhosttyRenderCell): boolean {
  return !cell.style.invisible && canBatchBackground(cell);
}
