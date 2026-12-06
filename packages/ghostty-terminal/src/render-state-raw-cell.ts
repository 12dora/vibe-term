import type { GhosttyBindings } from './ghostty-wasm';

// ghostty page.zig `Cell = packed struct(u64)`，按低/高两个 u32 读取：
// lo: content_tag 0..1，codepoint 2..22（content 联合体 2..25）；
// hi（位 32 起）: style_id 横跨 26..41，wide 42..43，protected 44，hyperlink 45。
const CONTENT_TAG_MASK = 0b11;
const CONTENT_TAG_BG_COLOR_PALETTE = 2;
const CODEPOINT_SHIFT = 2;
const CODEPOINT_MASK = 0x1f_ffff;
const HI_WIDE_SHIFT = 10;
const HI_WIDE_MASK = 0b11;
const HI_HYPERLINK_BIT = 1 << 13;

const GHOSTTY_SUCCESS = 0;
const GHOSTTY_CELL_DATA_CODEPOINT = 1;

export function rawCellCodepoint(lo: number): number {
  return (lo & CONTENT_TAG_MASK) < CONTENT_TAG_BG_COLOR_PALETTE
    ? (lo >>> CODEPOINT_SHIFT) & CODEPOINT_MASK
    : 0;
}

export function rawCellHasText(lo: number): boolean {
  return rawCellCodepoint(lo) !== 0;
}

export function rawCellWide(hi: number): number {
  return (hi >>> HI_WIDE_SHIFT) & HI_WIDE_MASK;
}

export function rawCellHasHyperlink(hi: number): boolean {
  return (hi & HI_HYPERLINK_BIT) !== 0;
}

// 8 个 bool 字节连续时按两个 u32 读：字节都是 0/1 才能直接压位，否则返回 -1 走逐字节路径。
export function packBoolBytes(low: number, high: number): number {
  if (((low | high) & 0xfefe_fefe) !== 0) {
    return -1;
  }
  return (
    ((low | (low >>> 7) | (low >>> 14) | (low >>> 21)) & 0xf) |
    (((high | (high >>> 7) | (high >>> 14) | (high >>> 21)) & 0xf) << 4)
  );
}

export type RawCellCheckSlots = {
  u32: number;
  rawCellKeys: number;
  rawCellValues: number;
  rawCellCount: number;
  multiWritten: number;
  rawCellWide: number;
  rawCellHasText: number;
  rawCellHasHyperlink: number;
};

const SAMPLE_CODEPOINTS = [
  0, 0x20, 0x41, 0x7f, 0x80, 0x301, 0x4e2d, 0xffff, 0x1f600, 0x10ffff, 0x1f_ffff,
];
// content 联合体高位（u21 之外）、style_id、semantic_content 与 padding 全置位，确认它们不串进被解码的字段
const NOISE_VARIANTS = [
  [0, 0],
  [0xff80_0000, 0xffff_c3ff],
] as const;

function rawCellSample(
  noise: readonly [number, number],
  tag: number,
  codepoint: number,
  wide: number,
  flags: number
): [number, number] {
  return [
    (noise[0] | tag | (codepoint << CODEPOINT_SHIFT)) >>> 0,
    (noise[1] | (wide << HI_WIDE_SHIFT) | (flags << 12)) >>> 0,
  ];
}

// 各字段按位独立：每种 tag 下分别遍历全部码点、以及 wide × protected × hyperlink 的全组合
function* sampleRawCells(): Generator<[number, number]> {
  for (const noise of NOISE_VARIANTS) {
    for (let tag = 0; tag < 4; tag += 1) {
      for (const codepoint of SAMPLE_CODEPOINTS) {
        yield rawCellSample(noise, tag, codepoint, 0, 0);
      }
      for (let wide = 0; wide < 4; wide += 1) {
        for (let flags = 0; flags < 4; flags += 1) {
          yield rawCellSample(noise, tag, 0x4e2d, wide, flags);
        }
      }
    }
  }
}

function matchesWasmDecode(
  bindings: GhosttyBindings,
  slots: RawCellCheckSlots,
  lo: number,
  hi: number
): boolean {
  const raw = (BigInt(hi) << 32n) | BigInt(lo);
  const wasm = bindings.exports;
  const view = bindings.view();
  view.setUint32(slots.u32, 0xffff_ffff, true);
  if (wasm.ghostty_cell_get(raw, GHOSTTY_CELL_DATA_CODEPOINT, slots.u32) !== GHOSTTY_SUCCESS) {
    return false;
  }
  if (view.getUint32(slots.u32, true) !== rawCellCodepoint(lo)) {
    return false;
  }
  view.setInt32(slots.rawCellWide, -1, true);
  view.setUint8(slots.rawCellHasText, 0xff);
  view.setUint8(slots.rawCellHasHyperlink, 0xff);
  const result = wasm.ghostty_cell_get_multi(
    raw,
    slots.rawCellCount,
    slots.rawCellKeys,
    slots.rawCellValues,
    slots.multiWritten
  );
  return (
    result === GHOSTTY_SUCCESS &&
    view.getInt32(slots.rawCellWide, true) === rawCellWide(hi) &&
    (view.getUint8(slots.rawCellHasText) !== 0) === rawCellHasText(lo) &&
    (view.getUint8(slots.rawCellHasHyperlink) !== 0) === rawCellHasHyperlink(hi)
  );
}

const verifiedBindings = new WeakMap<GhosttyBindings, boolean>();

// 与 wasm 的 ghostty_cell_get(_multi) 逐项对照一次；任一不符则该 bindings 永久走 wasm 解码。
export function verifyRawCellDecode(bindings: GhosttyBindings, slots: RawCellCheckSlots): boolean {
  const cached = verifiedBindings.get(bindings);
  if (cached !== undefined) {
    return cached;
  }
  let ok = true;
  try {
    for (const [lo, hi] of sampleRawCells()) {
      if (!matchesWasmDecode(bindings, slots, lo, hi)) {
        ok = false;
        break;
      }
    }
  } catch {
    ok = false;
  }
  verifiedBindings.set(bindings, ok);
  return ok;
}
