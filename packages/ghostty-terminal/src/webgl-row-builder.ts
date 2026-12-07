import { drawBlockElement, drawCellDecorations } from './canvas-block-elements';
import {
  type CellStyleResolver,
  blockElementCodepoint,
  cellBackgroundColor,
  colorKey,
  fontVariantIndex,
  foregroundColorKey,
  hasDecorations,
  hasVisibleGlyph,
  isSpacerCell,
} from './canvas-cell-style';
import { type MainLayerMetrics, canBatchGlyph, cellDeviceWidth } from './canvas-main-layer';
import { type GlyphAtlas, MAX_GLYPH_SPAN } from './glyph-atlas';
import type { GhosttyRenderCell, GhosttyRenderRow, GhosttyRenderSnapshotMeta } from './types';

type SnapshotColors = GhosttyRenderSnapshotMeta['colors'];

/** 每个实例 8 个 float：矩形 x/y/w/h + 纯色（预乘 rgba）或纹理（u/v/layer/-）。 */
export const INSTANCE_FLOATS = 8;

/** 一行的实例数据（行内坐标，y 相对行顶）；按 cells 数组身份缓存，滚动位移时整行复用。 */
export type RowInstances = {
  background: Float32Array;
  glyphs: Float32Array;
  foreground: Float32Array;
  generation: number;
  colors: SnapshotColors;
  metricsVersion: number;
};

class InstanceList {
  data = new Float32Array(INSTANCE_FLOATS * 256);
  count = 0;

  /** 占一个实例槽并写入前 4 个 float（矩形），返回其在 data 中的偏移；调用方写后 4 个。 */
  claimRect(x: number, y: number, w: number, h: number): number {
    if ((this.count + 1) * INSTANCE_FLOATS > this.data.length) {
      const next = new Float32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    const offset = this.count * INSTANCE_FLOATS;
    const data = this.data;
    data[offset] = x;
    data[offset + 1] = y;
    data[offset + 2] = w;
    data[offset + 3] = h;
    this.count += 1;
    return offset;
  }

  take(): Float32Array {
    const out = this.data.slice(0, this.count * INSTANCE_FLOATS);
    this.count = 0;
    return out;
  }
}

// 块元素与装饰线复用 2D 路径的同一份几何（drawBlockElement / drawCellDecorations），
// 这里把它们的 fillRect 收成纯色实例，保证两条路径像素级一致。
class SolidCollector {
  globalAlpha = 1;
  color = 0;

  constructor(private readonly list: InstanceList) {}

  fillRect(x: number, y: number, width: number, height: number): void {
    const alpha = this.globalAlpha;
    const color = this.color;
    const offset = this.list.claimRect(x, y, width, height);
    const data = this.list.data;
    data[offset + 4] = (((color >> 16) & 0xff) / 255) * alpha;
    data[offset + 5] = (((color >> 8) & 0xff) / 255) * alpha;
    data[offset + 6] = ((color & 0xff) / 255) * alpha;
    data[offset + 7] = alpha;
  }
}

// 连写字体（Fira Code、JetBrains Mono 等）的连字几乎都由 ASCII 运算符组成（-> != === <= ::）。
// 2D 路径按样式 run 整段 fillText 时它们会成连字；GPU 路径逐格取图集，把同样式的连续运算符
// 作为一个多格条目光栅化，保留连字效果。括号、引号、逗号、分号不参与连字，逐格取用。
const NON_LIGATURE_PUNCTUATION = new Set([...',;()[]{}"\'`'].map((char) => char.charCodeAt(0)));

function cellBaseSpan(cell: GhosttyRenderCell): number {
  return cell.widthKind === 'wide' ? 2 : 1;
}

function isLigatureCandidate(cell: GhosttyRenderCell): boolean {
  if (cell.codepoints.length !== 1 || !canBatchGlyph(cell)) {
    return false;
  }
  const codepoint = cell.codepoints[0];
  return (
    ((codepoint >= 0x21 && codepoint <= 0x2f) ||
      (codepoint >= 0x3a && codepoint <= 0x40) ||
      (codepoint >= 0x5b && codepoint <= 0x60) ||
      (codepoint >= 0x7b && codepoint <= 0x7e)) &&
    !NON_LIGATURE_PUNCTUATION.has(codepoint)
  );
}

export class RowInstanceBuilder {
  private readonly background = new InstanceList();
  private readonly glyphs = new InstanceList();
  private readonly foreground = new InstanceList();
  private readonly backgroundSolids = new SolidCollector(this.background);
  private readonly foregroundSolids = new SolidCollector(this.foreground);

  constructor(
    private readonly atlas: GlyphAtlas,
    private readonly cellStyle: CellStyleResolver
  ) {}

  /** null = 图集已满，本行未建完。 */
  build(
    row: GhosttyRenderRow,
    colors: SnapshotColors,
    metrics: MainLayerMetrics,
    metricsVersion: number
  ): RowInstances | null {
    this.buildBackground(row.cells, colors, metrics);
    if (!this.buildForeground(row.cells, colors, metrics)) {
      this.background.take();
      this.glyphs.take();
      this.foreground.take();
      return null;
    }
    return {
      background: this.background.take(),
      glyphs: this.glyphs.take(),
      foreground: this.foreground.take(),
      generation: this.atlas.generation,
      colors,
      metricsVersion,
    };
  }

  // 默认底色由整屏 clear 铺好，这里只出非默认底色；同色相邻格合并成一个矩形。
  private buildBackground(
    cells: readonly GhosttyRenderCell[],
    colors: SnapshotColors,
    metrics: MainLayerMetrics
  ): void {
    const defaultKey = colorKey(colors.background);
    const { deviceCellWidth, deviceCellHeight } = metrics;
    let runColor = -1;
    let runStart = 0;
    let runEnd = 0;
    const flush = (): void => {
      if (runColor >= 0) {
        this.backgroundSolids.color = runColor;
        this.backgroundSolids.fillRect(runStart, 0, runEnd - runStart, deviceCellHeight);
      }
      runColor = -1;
    };
    for (const cell of cells) {
      if (isSpacerCell(cell)) {
        continue;
      }
      const key = colorKey(cellBackgroundColor(cell, colors));
      if (key === defaultKey) {
        flush();
        continue;
      }
      const x = cell.x * deviceCellWidth;
      if (key !== runColor || x !== runEnd) {
        flush();
        runColor = key;
        runStart = x;
      }
      runEnd = x + cellDeviceWidth(cell, deviceCellWidth);
    }
    flush();
  }

  private buildForeground(
    cells: readonly GhosttyRenderCell[],
    colors: SnapshotColors,
    metrics: MainLayerMetrics
  ): boolean {
    const { deviceCellWidth, deviceCellHeight } = metrics;
    const decoration = {
      cellHeight: deviceCellHeight,
      textTopGap: metrics.textTopGap,
      glyphBoxHeight: metrics.glyphBoxHeight,
      lineThickness: Math.max(1, Math.round(metrics.dpr)),
    };
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index];
      if (!hasVisibleGlyph(cell)) {
        continue;
      }
      const x = cell.x * deviceCellWidth;
      const width = cellDeviceWidth(cell, deviceCellWidth);
      const color = foregroundColorKey(cell, colors);
      const blockCodepoint = blockElementCodepoint(cell);
      if (blockCodepoint >= 0) {
        this.foregroundSolids.color = color;
        drawBlockElement(this.foregroundSolids, blockCodepoint, x, 0, width, deviceCellHeight);
      } else {
        const baseSpan = cellBaseSpan(cell);
        const end = this.ligatureRunEnd(cells, index, colors, color, metrics.maxTextRun);
        let text = cell.text;
        for (let at = index + 1; at <= end; at += 1) {
          text += cells[at].text;
        }
        const span = baseSpan + (end - index);
        index = end;
        if (!this.pushGlyph(text, cell, color, span, x)) {
          return false;
        }
      }
      if (hasDecorations(cell.style)) {
        this.foregroundSolids.color = color;
        drawCellDecorations(this.foregroundSolids, cell.style, x, 0, width, decoration);
      }
    }
    return true;
  }

  // 自 index 起向右延伸同样式的连字候选格，返回终点（含）；非候选格返回 index 本身。
  private ligatureRunEnd(
    cells: readonly GhosttyRenderCell[],
    index: number,
    colors: SnapshotColors,
    color: number,
    maxTextRun: number
  ): number {
    const cell = cells[index];
    if (!isLigatureCandidate(cell)) {
      return index;
    }
    const variant = fontVariantIndex(cell.style);
    // 与 2D 批绘同一上限：实测字宽与 cell 宽有残差时整段 fillText 会累积漂移，maxTextRun
    // 已把累积误差限在 0.4px 内。
    const maxSpan = Math.min(MAX_GLYPH_SPAN, maxTextRun);
    let span = cellBaseSpan(cell);
    let end = index;
    while (span < maxSpan && end + 1 < cells.length) {
      const next = cells[end + 1];
      if (
        next.x !== cell.x + span ||
        !isLigatureCandidate(next) ||
        fontVariantIndex(next.style) !== variant ||
        foregroundColorKey(next, colors) !== color
      ) {
        break;
      }
      span += 1;
      end += 1;
    }
    return end;
  }

  private pushGlyph(
    text: string,
    cell: GhosttyRenderCell,
    color: number,
    span: number,
    x: number
  ): boolean {
    const entry = this.atlas.glyph(
      text,
      this.cellStyle.resolveFont(cell.style),
      fontVariantIndex(cell.style),
      color,
      span
    );
    if (!entry) {
      return false;
    }
    if (entry.w > 0) {
      const offset = this.glyphs.claimRect(x + entry.dx, entry.dy, entry.w, entry.h);
      const data = this.glyphs.data;
      data[offset + 4] = entry.u;
      data[offset + 5] = entry.v;
      data[offset + 6] = entry.layer;
      data[offset + 7] = 0;
    }
    return true;
  }
}
