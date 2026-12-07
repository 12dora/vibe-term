import type { GhosttyRenderStateResources } from './render-state';
import { verifyRawCellDecode } from './render-state-raw-cell';

const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW = 1;
const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE = 2;
const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_LEN = 3;
const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR = 5;
const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR = 6;

const GHOSTTY_CELL_DATA_WIDE = 3;
const GHOSTTY_CELL_DATA_HAS_TEXT = 4;
const GHOSTTY_CELL_DATA_HAS_HYPERLINK = 7;

const ROW_CELL_KEYS = [
  GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
  GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_LEN,
  GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
  GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR,
  GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR,
] as const;
const RAW_CELL_KEYS = [
  GHOSTTY_CELL_DATA_WIDE,
  GHOSTTY_CELL_DATA_HAS_TEXT,
  GHOSTTY_CELL_DATA_HAS_HYPERLINK,
] as const;
export const ROW_CELL_BATCH_COUNT = ROW_CELL_KEYS.length;
export const RAW_CELL_BATCH_COUNT = RAW_CELL_KEYS.length;
export const GRAPHEME_SCRATCH_CODEPOINTS = 64;

const STYLE_FLAG_FIELDS = [
  'bold',
  'italic',
  'faint',
  'blink',
  'inverse',
  'invisible',
  'strikethrough',
  'overline',
] as const;

export type RenderStateScratch = {
  base: number;
  size: number;
  u32: number;
  u8: number;
  cellRaw: number;
  cellGraphemeLen: number;
  cellStyle: number;
  cellFg: number;
  cellBg: number;
  rawCellWide: number;
  rawCellHasText: number;
  rawCellHasHyperlink: number;
  rowCellKeys: number;
  rowCellValues: number;
  rawCellKeys: number;
  rawCellValues: number;
  multiWritten: number;
  colors: number;
  graphemes: number;
  colorsSize: number;
  styleSize: number;
  styleSizeOffset: number;
  styleFlagOffsets: number[];
  styleFlagsPackedOffset: number;
  rawCellDecode: boolean;
  styleUnderlineOffset: number;
  colorsPaletteOffset: number;
  colorsBackgroundOffset: number;
  colorsForegroundOffset: number;
  colorsCursorOffset: number;
  colorsCursorHasValueOffset: number;
};

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function contiguousOffset(offsets: readonly number[]): number {
  return offsets.every((offset, index) => offset === offsets[0] + index) ? offsets[0] : -1;
}

function writeBatchLayout(
  view: DataView,
  keysPtr: number,
  valuesPtr: number,
  keys: readonly number[],
  values: readonly number[]
): void {
  for (let index = 0; index < keys.length; index += 1) {
    view.setUint32(keysPtr + index * 4, keys[index], true);
    view.setUint32(valuesPtr + index * 4, values[index], true);
  }
}

interface ScratchLayout {
  styleOffset: number;
  fgOffset: number;
  bgOffset: number;
  rawCellWideOffset: number;
  rawCellHasTextOffset: number;
  rawCellHasHyperlinkOffset: number;
  rowCellKeysOffset: number;
  rowCellValuesOffset: number;
  rawCellKeysOffset: number;
  rawCellValuesOffset: number;
  multiWrittenOffset: number;
  colorsOffset: number;
  graphemesOffset: number;
  allocationSize: number;
}

function computeScratchLayout(
  styleSize: number,
  colorSize: number,
  colorsSize: number
): ScratchLayout {
  const styleOffset = 16;
  const fgOffset = styleOffset + styleSize;
  const bgOffset = fgOffset + colorSize;
  const rawCellWideOffset = alignUp(bgOffset + colorSize, 4);
  const rawCellHasTextOffset = rawCellWideOffset + 4;
  const rawCellHasHyperlinkOffset = rawCellHasTextOffset + 1;
  const rowCellKeysOffset = alignUp(rawCellHasHyperlinkOffset + 1, 4);
  const rowCellValuesOffset = rowCellKeysOffset + ROW_CELL_BATCH_COUNT * 4;
  const rawCellKeysOffset = rowCellValuesOffset + ROW_CELL_BATCH_COUNT * 4;
  const rawCellValuesOffset = rawCellKeysOffset + RAW_CELL_BATCH_COUNT * 4;
  const multiWrittenOffset = rawCellValuesOffset + RAW_CELL_BATCH_COUNT * 4;
  const colorsOffset = alignUp(multiWrittenOffset + 4, 8);
  const graphemesOffset = alignUp(colorsOffset + colorsSize, 8);
  const usedSize = graphemesOffset + GRAPHEME_SCRATCH_CODEPOINTS * 4;
  return {
    styleOffset,
    fgOffset,
    bgOffset,
    rawCellWideOffset,
    rawCellHasTextOffset,
    rawCellHasHyperlinkOffset,
    rowCellKeysOffset,
    rowCellValuesOffset,
    rawCellKeysOffset,
    rawCellValuesOffset,
    multiWrittenOffset,
    colorsOffset,
    graphemesOffset,
    allocationSize: usedSize + 8,
  };
}

function writeScratchBatches(view: DataView, scratch: RenderStateScratch): void {
  writeBatchLayout(view, scratch.rowCellKeys, scratch.rowCellValues, ROW_CELL_KEYS, [
    scratch.cellRaw,
    scratch.cellGraphemeLen,
    scratch.cellStyle,
    scratch.cellFg,
    scratch.cellBg,
  ]);
  writeBatchLayout(view, scratch.rawCellKeys, scratch.rawCellValues, RAW_CELL_KEYS, [
    scratch.rawCellWide,
    scratch.rawCellHasText,
    scratch.rawCellHasHyperlink,
  ]);
}

export function ensureRenderStateScratch(
  resources: GhosttyRenderStateResources
): RenderStateScratch {
  if (resources.scratch) {
    return resources.scratch;
  }

  const bindings = resources.bindings;
  const styleSize = bindings.typeSize('GhosttyStyle');
  const colorsSize = bindings.typeSize('GhosttyRenderStateColors');
  const layout = computeScratchLayout(styleSize, bindings.typeSize('GhosttyColorRgb'), colorsSize);
  // 字段查询可能抛错（ABI 不匹配）：全部查完再分配 WASM 内存，避免抛错时泄漏这块 scratch。
  const styleFlagOffsets = STYLE_FLAG_FIELDS.map(
    (name) => bindings.field('GhosttyStyle', name).offset
  );
  const fieldOffsets = {
    styleSizeOffset: bindings.field('GhosttyStyle', 'size').offset,
    styleUnderlineOffset: bindings.field('GhosttyStyle', 'underline').offset,
    colorsPaletteOffset: bindings.field('GhosttyRenderStateColors', 'palette').offset,
    colorsBackgroundOffset: bindings.field('GhosttyRenderStateColors', 'background').offset,
    colorsForegroundOffset: bindings.field('GhosttyRenderStateColors', 'foreground').offset,
    colorsCursorOffset: bindings.field('GhosttyRenderStateColors', 'cursor').offset,
    colorsCursorHasValueOffset: bindings.field('GhosttyRenderStateColors', 'cursor_has_value')
      .offset,
  };
  const base = bindings.allocBytes(layout.allocationSize);
  const aligned = alignUp(base, 8);

  const scratch: RenderStateScratch = {
    base,
    size: layout.allocationSize,
    u32: aligned + 8,
    u8: aligned + 12,
    cellRaw: aligned,
    cellGraphemeLen: aligned + 8,
    cellStyle: aligned + layout.styleOffset,
    cellFg: aligned + layout.fgOffset,
    cellBg: aligned + layout.bgOffset,
    rawCellWide: aligned + layout.rawCellWideOffset,
    rawCellHasText: aligned + layout.rawCellHasTextOffset,
    rawCellHasHyperlink: aligned + layout.rawCellHasHyperlinkOffset,
    rowCellKeys: aligned + layout.rowCellKeysOffset,
    rowCellValues: aligned + layout.rowCellValuesOffset,
    rawCellKeys: aligned + layout.rawCellKeysOffset,
    rawCellValues: aligned + layout.rawCellValuesOffset,
    multiWritten: aligned + layout.multiWrittenOffset,
    colors: aligned + layout.colorsOffset,
    graphemes: aligned + layout.graphemesOffset,
    colorsSize,
    styleSize,
    styleFlagOffsets,
    styleFlagsPackedOffset: contiguousOffset(styleFlagOffsets),
    rawCellDecode: false,
    ...fieldOffsets,
  };

  writeScratchBatches(bindings.view(), scratch);
  resources.scratch = scratch;
  scratch.rawCellDecode = verifyRawCellDecode(bindings, {
    ...scratch,
    rawCellCount: RAW_CELL_BATCH_COUNT,
  });
  return scratch;
}

export function releaseRenderStateScratch(resources: GhosttyRenderStateResources): void {
  const scratch = resources.scratch;
  if (!scratch) {
    return;
  }
  resources.bindings.freeBytes(scratch.base, scratch.size);
  resources.scratch = null;
}
