import { describe, expect, test } from 'bun:test';
import { type AtlasEntry, GlyphAtlas, MAX_GLYPH_SPAN, inkBounds } from './glyph-atlas';
import { ShelfPacker } from './glyph-atlas-packer';
import { createFakeRaster } from './test-support/fake-raster';

const CELL_W = 10;
const CELL_H = 20;
const METRICS = { deviceCellWidth: CELL_W, deviceCellHeight: CELL_H, textBaselineY: 16, fontKey: 'mono|13' };
const FONT = '13px mono';

function createAtlas(pageSize = 256, maxPages = 2) {
  const raster = createFakeRaster(CELL_W, CELL_H);
  const atlas = new GlyphAtlas({ pageSize, maxPages, surface: raster.surface });
  atlas.configure(METRICS);
  return { atlas, raster };
}

function overlaps(a: AtlasEntry, b: AtlasEntry): boolean {
  return (
    a.layer === b.layer &&
    a.u < b.u + b.w &&
    b.u < a.u + a.w &&
    a.v < b.v + b.h &&
    b.v < a.v + a.h
  );
}

describe('ShelfPacker', () => {
  test('同高字形排在同一货架，放不下另起货架，页满返回 null', () => {
    const packer = new ShelfPacker(32, 32);
    expect(packer.place(10, 10)).toEqual({ x: 0, y: 0 });
    expect(packer.place(10, 10)).toEqual({ x: 10, y: 0 });
    expect(packer.place(10, 10)).toEqual({ x: 20, y: 0 });
    expect(packer.place(10, 10)).toEqual({ x: 0, y: 10 });
    expect(packer.place(40, 1)).toBeNull();
    expect(packer.place(10, 12)).toEqual({ x: 0, y: 20 });
    expect(packer.place(10, 12)).toEqual({ x: 10, y: 20 });
    expect(packer.place(10, 13)).toBeNull();
    packer.reset();
    expect(packer.place(32, 32)).toEqual({ x: 0, y: 0 });
  });

  test('矮字形不占用远高于它的货架', () => {
    const packer = new ShelfPacker(64, 64);
    packer.place(10, 40);
    expect(packer.place(10, 4)).toEqual({ x: 0, y: 40 });
  });
});

describe('GlyphAtlas', () => {
  test('同一（文本，变体，颜色，跨度）只光栅一次；换色 / 换变体各自成条目', () => {
    const { atlas, raster } = createAtlas();
    const a = atlas.glyph('A', FONT, 0, 0xff0000, 1);
    expect(atlas.glyph('A', FONT, 0, 0xff0000, 1)).toBe(a);
    expect(raster.draws).toHaveLength(1);
    expect(raster.draws[0].fillStyle).toBe('rgb(255 0 0)');
    atlas.glyph('A', FONT, 0, 0x00ff00, 1);
    atlas.glyph('A', `bold ${FONT}`, 2, 0xff0000, 1);
    expect(raster.draws).toHaveLength(3);
    expect(atlas.entryCount).toBe(3);
  });

  test('墨迹按真实边界裁切，偏移相对 cell 左上角', () => {
    const { atlas } = createAtlas();
    const entry = atlas.glyph('A', FONT, 0, 0xffffff, 1);
    expect(entry).toMatchObject({ w: CELL_W - 2, h: CELL_H, dx: 1, dy: -2 });
  });

  test('宽字符跨两格、组合记号按整簇成一个条目，空白无墨迹', () => {
    const { atlas, raster } = createAtlas();
    const wide = atlas.glyph('界', FONT, 0, 0xffffff, 2);
    expect(wide?.w).toBe(CELL_W - 2);
    const combining = atlas.glyph('é', FONT, 0, 0xffffff, 1);
    expect(raster.draws.at(-1)?.text).toBe('é');
    expect(combining?.w).toBe(CELL_W - 2);
    const ligature = atlas.glyph('->', FONT, 0, 0xffffff, 2);
    expect(ligature?.w).toBe(2 * CELL_W - 2);
    expect(atlas.glyph(' ', FONT, 0, 0xffffff, 1)).toMatchObject({ w: 0 });
  });

  test('光栅盒四周各留一格，容得下最大跨度', () => {
    const { raster } = createAtlas();
    expect(raster.size()).toEqual({ width: (MAX_GLYPH_SPAN + 2) * CELL_W, height: 3 * CELL_H });
  });

  test('条目互不重叠，像素按预乘 alpha 写入并记录脏行带', () => {
    const { atlas } = createAtlas();
    const entries: AtlasEntry[] = [];
    for (let code = 0x41; code < 0x41 + 40; code += 1) {
      const entry = atlas.glyph(String.fromCharCode(code), FONT, 0, 0xffffff, 1);
      if (entry) entries.push(entry);
    }
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        expect(overlaps(entries[i], entries[j])).toBeFalse();
      }
    }
    const first = entries[0];
    const page = atlas.pages[first.layer].data;
    const offset = (first.v * atlas.pageSize + first.u) * 4;
    expect([...page.subarray(offset, offset + 4)]).toEqual([128, 64, 0, 128]);
    const dirty = atlas.takeDirty(0);
    expect(dirty?.from).toBe(0);
    expect(dirty?.to).toBeGreaterThan(0);
    expect(atlas.takeDirty(0)).toBeNull();
  });

  test('超出页数上限返回 null；reset 清空并递增代号后可继续使用', () => {
    const { atlas } = createAtlas(32, 2);
    let overflowed = false;
    for (let code = 0x41; code < 0x41 + 64; code += 1) {
      if (!atlas.glyph(String.fromCharCode(code), FONT, 0, 0xffffff, 1)) {
        overflowed = true;
        break;
      }
    }
    expect(overflowed).toBeTrue();
    expect(atlas.pages).toHaveLength(2);
    const generation = atlas.generation;
    atlas.reset();
    expect(atlas.generation).toBe(generation + 1);
    expect(atlas.pages).toHaveLength(0);
    expect(atlas.entryCount).toBe(0);
    expect(atlas.glyph('A', FONT, 0, 0xffffff, 1)).not.toBeNull();
  });

  test('度量 / 字体不变时 configure 不重建；变化（DPR、字号）整体重建', () => {
    const { atlas } = createAtlas();
    atlas.glyph('A', FONT, 0, 0xffffff, 1);
    const generation = atlas.generation;
    atlas.configure({ ...METRICS });
    expect(atlas.generation).toBe(generation);
    atlas.configure({ ...METRICS, deviceCellWidth: 20, deviceCellHeight: 40 });
    expect(atlas.generation).toBe(generation + 1);
    expect(atlas.entryCount).toBe(0);
    atlas.configure({ ...METRICS, deviceCellWidth: 20, deviceCellHeight: 40, fontKey: 'mono|26' });
    expect(atlas.generation).toBe(generation + 2);
  });

  test('inkBounds 找不到墨迹返回 null', () => {
    expect(inkBounds(new Uint8Array(16), 2, 2)).toBeNull();
    const pixels = new Uint8Array(3 * 3 * 4);
    pixels[(1 * 3 + 2) * 4 + 3] = 1;
    expect(inkBounds(pixels, 3, 3)).toEqual({ x: 2, y: 1, w: 1, h: 1 });
  });
});
