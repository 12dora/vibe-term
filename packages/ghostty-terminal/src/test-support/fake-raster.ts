import type { RasterContext, RasterSurface } from '../glyph-atlas';

// 光栅替身：墨迹矩形 = 每个码位占一格、四周内缩 1 像素；空白文本无墨迹。
// 记录每次 fillText，单测据此断言「同一条目只光栅一次」。
export function createFakeRaster(cellWidth: number, cellHeight: number) {
  const draws: Array<{ text: string; x: number; y: number; font: string; fillStyle: string }> = [];
  let width = 0;
  let height = 0;
  let pending: { text: string; x: number; y: number } | null = null;
  const context = {
    font: '',
    fillStyle: '',
    textBaseline: 'alphabetic',
    clearRect() {
      pending = null;
    },
    fillText(text: string, x: number, y: number) {
      pending = { text, x, y };
      draws.push({ text, x, y, font: context.font, fillStyle: String(context.fillStyle) });
    },
    getImageData(_x: number, _y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      const ink = pending && pending.text.trim() !== '' ? pending : null;
      if (ink) {
        const cells = Math.max(1, [...ink.text.normalize('NFC')].length);
        const left = ink.x + 1;
        const top = ink.y - cellHeight + 2;
        const right = Math.min(w, ink.x + cells * cellWidth - 1);
        const bottom = Math.min(h, ink.y + 2);
        for (let y = top; y < bottom; y += 1) {
          for (let x = left; x < right; x += 1) {
            const offset = (y * w + x) * 4;
            data[offset] = 255;
            data[offset + 1] = 128;
            data[offset + 2] = 0;
            data[offset + 3] = 128;
          }
        }
      }
      return { data, width: w, height: h } as ImageData;
    },
  };
  const surface: RasterSurface = {
    context: context as unknown as RasterContext,
    resize(nextWidth, nextHeight) {
      width = nextWidth;
      height = nextHeight;
    },
  };
  return { surface, draws, size: () => ({ width, height }) };
}
