import { describe, expect, test } from 'bun:test';
import { CellStyleResolver } from './canvas-cell-style';
import type { MainLayerMetrics } from './canvas-main-layer';
import { GlyphAtlas } from './glyph-atlas';
import { createFakeRaster } from './test-support/fake-raster';
import type {
  GhosttyColorRgb,
  GhosttyRenderCell,
  GhosttyRenderCellStyle,
  GhosttyRenderRow,
  GhosttyRenderSnapshotMeta,
} from './types';
import { INSTANCE_FLOATS, RowInstanceBuilder } from './webgl-row-builder';

const STYLE: GhosttyRenderCellStyle = {
  bold: false,
  italic: false,
  faint: false,
  blink: false,
  inverse: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  underline: 0,
};
const WHITE = { r: 255, g: 255, b: 255 };
const BLACK = { r: 0, g: 0, b: 0 };
const RED = { r: 255, g: 0, b: 0 };
const COLORS: GhosttyRenderSnapshotMeta['colors'] = {
  background: BLACK,
  foreground: WHITE,
  cursor: null,
  palette: [],
};
const METRICS: MainLayerMetrics = {
  cols: 20,
  rows: 2,
  dpr: 1,
  deviceCellWidth: 10,
  deviceCellHeight: 20,
  deviceFontSize: 13,
  textTopGap: 2,
  textBaselineY: 16,
  glyphBoxHeight: 16,
  maxTextRun: 20,
};

type CellInit = Partial<Omit<GhosttyRenderCell, 'style'>> & {
  style?: Partial<GhosttyRenderCellStyle>;
};

function cell(x: number, text: string, init: CellInit = {}): GhosttyRenderCell {
  return {
    x,
    text,
    codepoints: [...text].map((char) => char.codePointAt(0) ?? 0),
    widthKind: 'narrow',
    hasText: text !== '',
    hasHyperlink: false,
    fgColor: null,
    bgColor: null,
    ...init,
    style: { ...STYLE, ...init.style },
  };
}

function rowOf(cells: GhosttyRenderCell[]): GhosttyRenderRow {
  return { y: 0, dirty: true, wrap: false, wrapContinuation: false, text: '', cells };
}

function setup(pageSize = 256, maxPages = 2) {
  const raster = createFakeRaster(METRICS.deviceCellWidth, METRICS.deviceCellHeight);
  const atlas = new GlyphAtlas({ pageSize, maxPages, surface: raster.surface });
  atlas.configure({
    deviceCellWidth: METRICS.deviceCellWidth,
    deviceCellHeight: METRICS.deviceCellHeight,
    textBaselineY: METRICS.textBaselineY,
    fontKey: 'mono|13',
  });
  const style = new CellStyleResolver('mono');
  style.resetFonts(13);
  return { raster, atlas, builder: new RowInstanceBuilder(atlas, style) };
}

function instances(data: Float32Array): number[][] {
  const out: number[][] = [];
  for (let offset = 0; offset < data.length; offset += INSTANCE_FLOATS) {
    out.push([...data.subarray(offset, offset + INSTANCE_FLOATS)]);
  }
  return out;
}

function rgba(color: GhosttyColorRgb, alpha = 1): number[] {
  return [color.r / 255, color.g / 255, color.b / 255].map((value) => value * alpha).concat(alpha);
}

describe('RowInstanceBuilder', () => {
  test('默认底色不出实例；同色相邻格合并，宽字符底色覆盖两格，spacer 跳过', () => {
    const { builder } = setup();
    const built = builder.build(
      rowOf([
        cell(0, 'a'),
        cell(1, 'b', { bgColor: RED }),
        cell(2, 'c', { bgColor: RED }),
        cell(3, '界', { bgColor: RED, widthKind: 'wide' }),
        cell(4, '', { bgColor: WHITE, widthKind: 'spacer-tail' }),
        cell(5, 'd'),
      ]),
      COLORS,
      METRICS,
      1
    );
    expect(instances(built?.background ?? new Float32Array())).toEqual([
      [10, 0, 40, 20, ...rgba(RED)],
    ]);
  });

  test('逐格取图集；inverse / faint 与 2D 路径同色；不可见与空格不出字形', () => {
    const { builder, raster } = setup();
    const built = builder.build(
      rowOf([
        cell(0, 'a'),
        cell(1, 'b', { style: { inverse: true }, fgColor: RED }),
        cell(2, 'c', { style: { faint: true } }),
        cell(3, 'x', { style: { invisible: true } }),
        cell(4, ''),
      ]),
      COLORS,
      METRICS,
      1
    );
    expect(raster.draws.map((draw) => [draw.text, draw.fillStyle])).toEqual([
      ['a', 'rgb(255 255 255)'],
      ['b', 'rgb(0 0 0)'],
      ['c', 'rgb(128 128 128)'],
    ]);
    const glyphs = instances(built?.glyphs ?? new Float32Array());
    expect(glyphs.map((instance) => instance[0])).toEqual([1, 11, 21]);
    expect(glyphs[0].slice(1, 4)).toEqual([-2, 8, 20]);
  });

  test('同样式连续 ASCII 标点按一个多格条目光栅（保留连写字体的连字）', () => {
    const { builder, raster } = setup();
    builder.build(
      rowOf([
        cell(0, '-'),
        cell(1, '>'),
        cell(2, ' '),
        cell(3, '='),
        cell(4, '=', { fgColor: RED }),
        cell(5, 'a'),
      ]),
      COLORS,
      METRICS,
      1
    );
    expect(raster.draws.map((draw) => draw.text)).toEqual(['->', ' ', '=', '=', 'a']);
  });

  test('连字跨度受 maxTextRun 限制（与 2D 批绘一致）；括号 / 引号 / 逗号逐格取用', () => {
    const { builder, raster } = setup();
    builder.build(
      rowOf([...'------'].map((char, x) => cell(x, char))),
      COLORS,
      { ...METRICS, maxTextRun: 2 },
      1
    );
    expect(raster.draws.map((draw) => draw.text)).toEqual(['--']);

    raster.draws.length = 0;
    builder.build(rowOf([...'(),;"=>'].map((char, x) => cell(x, char))), COLORS, METRICS, 1);
    expect(raster.draws.map((draw) => draw.text)).toEqual(['(', ')', ',', ';', '"', '=>']);
  });

  test('宽字符与组合记号整格取用', () => {
    const { builder, raster } = setup();
    const built = builder.build(
      rowOf([
        cell(0, '界', { widthKind: 'wide' }),
        cell(1, '', { widthKind: 'spacer-tail' }),
        cell(2, 'é'),
      ]),
      COLORS,
      METRICS,
      1
    );
    expect(raster.draws.map((draw) => draw.text)).toEqual(['界', 'é']);
    expect(instances(built?.glyphs ?? new Float32Array()).map((instance) => instance[0])).toEqual([
      1, 21,
    ]);
  });

  test('块元素与装饰线走纯色实例，几何与 2D 路径一致', () => {
    const { builder } = setup();
    const built = builder.build(
      rowOf([
        cell(0, '▀'),
        cell(1, '▒', { fgColor: RED }),
        cell(2, 'u', { style: { underline: 1 } }),
      ]),
      COLORS,
      METRICS,
      1
    );
    expect(instances(built?.foreground ?? new Float32Array())).toEqual([
      [0, 0, 10, 10, ...rgba(WHITE)],
      [10, 0, 10, 20, ...rgba(RED, 0.5)],
      [20, 17, 9, 1, ...rgba(WHITE)],
    ]);
  });

  test('图集满时返回 null，不留半行数据', () => {
    const { builder, atlas } = setup(32, 1);
    const cells = Array.from({ length: 8 }, (_, x) =>
      cell(x, String.fromCharCode(0x41 + x), { bgColor: RED })
    );
    expect(builder.build(rowOf(cells), COLORS, METRICS, 1)).toBeNull();
    atlas.reset();
    const retry = builder.build(rowOf([cell(0, 'A')]), COLORS, METRICS, 1);
    expect(retry?.background.length).toBe(0);
    expect(retry?.glyphs.length).toBe(INSTANCE_FLOATS);
    expect(retry?.generation).toBe(atlas.generation);
  });
});
