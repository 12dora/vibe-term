import { ShelfPacker } from './glyph-atlas-packer';

/** 图集里的一块字形墨迹：layer/u/v 为页内位置，dx/dy 为墨迹左上角相对 cell 左上角的偏移。w=0 表示无墨迹。 */
export type AtlasEntry = {
  layer: number;
  u: number;
  v: number;
  w: number;
  h: number;
  dx: number;
  dy: number;
};

export type AtlasRasterMetrics = {
  deviceCellWidth: number;
  deviceCellHeight: number;
  textBaselineY: number;
  /** 字体族 + 设备字号等决定字形外观的一切；变化即整体重建。 */
  fontKey: string;
};

/** 光栅化用的 2D 上下文最小能力（便于单测替身）。 */
export type RasterContext = Pick<
  CanvasRenderingContext2D,
  'clearRect' | 'fillText' | 'getImageData' | 'font' | 'fillStyle' | 'textBaseline'
>;

export type RasterSurface = {
  context: RasterContext;
  resize(width: number, height: number): void;
};

export type AtlasPage = {
  /** 预乘 alpha 的 RGBA，pageSize × pageSize。 */
  data: Uint8Array;
  packer: ShelfPacker;
  dirtyFrom: number;
  dirtyTo: number;
};

export type GlyphAtlasOptions = {
  pageSize: number;
  maxPages: number;
  surface: RasterSurface;
};

/** 一个图集条目最多横跨的 cell 数（符号连写簇按此切段）。 */
export const MAX_GLYPH_SPAN = 8;

const EMPTY_ENTRY: AtlasEntry = { layer: 0, u: 0, v: 0, w: 0, h: 0, dx: 0, dy: 0 };

function colorCss(color: number): string {
  return `rgb(${(color >> 16) & 0xff} ${(color >> 8) & 0xff} ${color & 0xff})`;
}

/**
 * 预光栅化字形图集：同一（文本，字形变体，前景色，跨度）只用 fillText 画一次，之后按矩形取用。
 * 按真实前景色光栅化而不是白色蒙版再着色——Skia 的文本伽马随颜色亮度变化，按色光栅才与
 * 直接 fillText 的观感一致；代价是彩色渐变文本会快速占满图集，由调用方在溢出时整体重置。
 * 容量上限 maxPages 页，页满后返回 null，不做部分淘汰：已缓存行的实例数据引用着页内坐标，
 * 整体重置 + 代号递增让所有引用一次性失效，比追踪逐页引用简单可靠。
 */
export class GlyphAtlas {
  readonly pages: AtlasPage[] = [];
  generation = 0;
  private readonly entries = new Map<number, Map<string, AtlasEntry>>();
  private metrics: AtlasRasterMetrics | null = null;
  private padX = 0;
  private padY = 0;

  constructor(private readonly options: GlyphAtlasOptions) {}

  get pageSize(): number {
    return this.options.pageSize;
  }

  get entryCount(): number {
    let count = 0;
    for (const map of this.entries.values()) {
      count += map.size;
    }
    return count;
  }

  configure(metrics: AtlasRasterMetrics): void {
    const current = this.metrics;
    if (
      current &&
      current.deviceCellWidth === metrics.deviceCellWidth &&
      current.deviceCellHeight === metrics.deviceCellHeight &&
      current.textBaselineY === metrics.textBaselineY &&
      current.fontKey === metrics.fontKey
    ) {
      return;
    }
    this.metrics = { ...metrics };
    // 四周各留一整格：斜体外伸、组合记号与「奇怪」Unicode 的升降部都能完整落进光栅盒。
    this.padX = metrics.deviceCellWidth;
    this.padY = metrics.deviceCellHeight;
    this.options.surface.resize(
      MAX_GLYPH_SPAN * metrics.deviceCellWidth + 2 * this.padX,
      metrics.deviceCellHeight + 2 * this.padY
    );
    this.reset();
  }

  reset(): void {
    this.pages.length = 0;
    this.entries.clear();
    this.generation += 1;
  }

  /** null = 图集已满（调用方应 reset 后整帧重建）。 */
  glyph(
    text: string,
    font: string,
    variant: number,
    color: number,
    span: number
  ): AtlasEntry | null {
    const key = color * 64 + variant * 16 + span;
    let byText = this.entries.get(key);
    const cached = byText?.get(text);
    if (cached) {
      return cached;
    }
    const entry = this.rasterize(text, font, color, span);
    if (!entry) {
      return null;
    }
    if (!byText) {
      byText = new Map();
      this.entries.set(key, byText);
    }
    byText.set(text, entry);
    return entry;
  }

  takeDirty(layer: number): { from: number; to: number } | null {
    const page = this.pages[layer];
    if (!page || page.dirtyTo <= page.dirtyFrom) {
      return null;
    }
    const range = { from: page.dirtyFrom, to: page.dirtyTo };
    page.dirtyFrom = this.pageSize;
    page.dirtyTo = 0;
    return range;
  }

  private rasterize(text: string, font: string, color: number, span: number): AtlasEntry | null {
    const metrics = this.metrics;
    if (!metrics) {
      return EMPTY_ENTRY;
    }
    const width = span * metrics.deviceCellWidth + 2 * this.padX;
    const height = metrics.deviceCellHeight + 2 * this.padY;
    const context = this.options.surface.context;
    context.clearRect(0, 0, width, height);
    context.font = font;
    context.fillStyle = colorCss(color);
    context.textBaseline = 'alphabetic';
    context.fillText(text, this.padX, this.padY + metrics.textBaselineY);
    const pixels = context.getImageData(0, 0, width, height).data;
    const box = inkBounds(pixels, width, height);
    if (!box) {
      return EMPTY_ENTRY;
    }
    const placed = this.allocate(box.w, box.h);
    if (!placed) {
      return null;
    }
    const page = this.pages[placed.layer];
    copyPremultiplied(
      { data: pixels, width },
      box,
      { data: page.data, width: this.pageSize },
      placed
    );
    page.dirtyFrom = Math.min(page.dirtyFrom, placed.y);
    page.dirtyTo = Math.max(page.dirtyTo, placed.y + box.h);
    return {
      layer: placed.layer,
      u: placed.x,
      v: placed.y,
      w: box.w,
      h: box.h,
      dx: box.x - this.padX,
      dy: box.y - this.padY,
    };
  }

  private allocate(width: number, height: number): { layer: number; x: number; y: number } | null {
    // 放不进整页的墨迹任何页都放不下：不要为它白开一页。
    if (width > this.pageSize || height > this.pageSize) {
      return null;
    }
    for (let layer = 0; layer < this.pages.length; layer += 1) {
      const position = this.pages[layer].packer.place(width, height);
      if (position) {
        return { layer, ...position };
      }
    }
    if (this.pages.length >= this.options.maxPages) {
      return null;
    }
    const size = this.pageSize;
    const page: AtlasPage = {
      data: new Uint8Array(size * size * 4),
      packer: new ShelfPacker(size, size),
      dirtyFrom: size,
      dirtyTo: 0,
    };
    this.pages.push(page);
    const position = page.packer.place(width, height);
    return position ? { layer: this.pages.length - 1, ...position } : null;
  }
}

type Box = { x: number; y: number; w: number; h: number };

export function inkBounds(pixels: ArrayLike<number>, width: number, height: number): Box | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (pixels[row + x * 4 + 3] !== 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

// getImageData 给的是非预乘 RGBA；纹理按预乘存，混合式 ONE / ONE_MINUS_SRC_ALPHA 与 2D 合成一致。
function copyPremultiplied(
  { data: source, width: sourceWidth }: { data: ArrayLike<number>; width: number },
  box: Box,
  { data: target, width: targetWidth }: { data: Uint8Array; width: number },
  at: { x: number; y: number }
): void {
  for (let y = 0; y < box.h; y += 1) {
    let from = ((box.y + y) * sourceWidth + box.x) * 4;
    let to = ((at.y + y) * targetWidth + at.x) * 4;
    for (let x = 0; x < box.w; x += 1) {
      const alpha = source[from + 3];
      target[to] = Math.round((source[from] * alpha) / 255);
      target[to + 1] = Math.round((source[from + 1] * alpha) / 255);
      target[to + 2] = Math.round((source[from + 2] * alpha) / 255);
      target[to + 3] = alpha;
      from += 4;
      to += 4;
    }
  }
}
