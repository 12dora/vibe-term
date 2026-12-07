import type { AcceleratedLayerOptions, AcceleratedMainLayer } from './accelerated-layer';
import type { LayerSurfaceSize } from './canvas-layer-surface';
import type { MainLayerMetrics } from './canvas-main-layer';
import { applyCanvasCssPixelSize } from './canvas-renderer-metrics';
import { GlyphAtlas, type RasterSurface } from './glyph-atlas';
import type { GhosttyRenderCell, GhosttyRenderRow, GhosttyRenderSnapshotMeta } from './types';
import { AtlasTexture, type GlPrograms, InstanceBatch, createPrograms } from './webgl-resources';
import { RowInstanceBuilder, type RowInstances } from './webgl-row-builder';

type SnapshotColors = GhosttyRenderSnapshotMeta['colors'];

const ATLAS_MAX_PAGES = 4;
// 图集在这段时间内被整体重置超过此次数，说明内容（如逐字真彩渐变）不适合按色光栅的图集，交回 2D。
const ATLAS_RESET_WINDOW_MS = 2000;
const ATLAS_RESET_LIMIT = 3;

function normalizeFamily(family: string): string {
  return family
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
}

/**
 * loadingdone 是页面级事件：只有本终端字体栈里的字体到达才会改变已光栅化的字形。
 * 事件不带 fontfaces（旧实现）时按相关处理。
 */
export function fontsAffectFamily(
  fontFamily: string,
  faces: Iterable<{ family: string }> | undefined
): boolean {
  if (!faces) {
    return true;
  }
  const families = new Set(fontFamily.split(',').map(normalizeFamily));
  for (const face of faces) {
    if (families.has(normalizeFamily(face.family))) {
      return true;
    }
  }
  return false;
}

function createRasterSurface(doc: Document): RasterSurface | null {
  const canvas = doc.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    return null;
  }
  return {
    context,
    resize(width, height) {
      canvas.width = width;
      canvas.height = height;
    },
  };
}

/**
 * WebGL2 主层：整屏每帧三次实例化绘制（非默认底色 → 字形图集 → 块元素 / 装饰线）。
 * 行实例按 cells 数组身份缓存（render-state 对未变的行复用同一数组，滚动位移也不例外），
 * 所以只有真正变化的行付构建成本——等价于 2D 路径的脏行重绘 + 滚动 blit。
 */
class WebGlMainLayer implements AcceleratedMainLayer {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly programs: GlPrograms;
  private readonly atlas: GlyphAtlas;
  private readonly texture: AtlasTexture;
  private readonly builder: RowInstanceBuilder;
  private readonly batches: {
    background: InstanceBatch;
    glyphs: InstanceBatch;
    foreground: InstanceBatch;
  };
  private rowCache = new WeakMap<GhosttyRenderCell[], RowInstances>();
  private metrics: MainLayerMetrics | null = null;
  private metricsVersion = 0;
  private resets: number[] = [];
  private lost = false;
  private readonly raster: RasterSurface;
  private readonly onContextLost: () => void;
  private readonly onFontsLoaded: (event: Event) => void;

  constructor(
    canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
    raster: RasterSurface,
    private readonly options: AcceleratedLayerOptions
  ) {
    this.canvas = canvas;
    this.gl = gl;
    this.raster = raster;
    // 上下文创建瞬间即丢失时 getParameter 返回 null：页尺寸会变成 0，整个图集不可用。
    const maxTexture = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
    const maxLayers = Number(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS));
    if (!(maxTexture > 0 && maxLayers > 0)) {
      throw new Error('webgl limits unavailable');
    }
    this.programs = createPrograms(gl);
    this.atlas = new GlyphAtlas({
      pageSize: Math.min(2048, maxTexture),
      maxPages: Math.max(1, Math.min(ATLAS_MAX_PAGES, maxLayers)),
      surface: raster,
    });
    this.texture = new AtlasTexture(gl, this.atlas);
    this.builder = new RowInstanceBuilder(this.atlas, options.cellStyle);
    this.batches = {
      background: new InstanceBatch(gl),
      glyphs: new InstanceBatch(gl),
      foreground: new InstanceBatch(gl),
    };
    this.onContextLost = () => {
      if (this.lost) {
        return;
      }
      this.lost = true;
      this.options.onLost();
    };
    // 字形按当时可用的字体光栅化；本终端字体栈里的字体（含 Nerd 图标二段）到达后已缓存的字形全部过期。
    // 屏上旧字形仍可读，重画交给协调器在下一帧（同步输出期间则在 ESU 之后）完成。
    this.onFontsLoaded = (event) => {
      const faces = (event as Event & { fontfaces?: Iterable<{ family: string }> }).fontfaces;
      if (!fontsAffectFamily(this.options.fontFamily, faces)) {
        return;
      }
      this.atlas.reset();
      this.options.requestRepaint();
    };
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.ownerDocument.fonts?.addEventListener?.('loadingdone', this.onFontsLoaded);
  }

  resize(size: LayerSurfaceSize, metrics: MainLayerMetrics): void {
    this.canvas.width = size.width;
    this.canvas.height = size.height;
    applyCanvasCssPixelSize(this.canvas.style, size.cssWidth, size.cssHeight);
    this.metrics = metrics;
    this.metricsVersion += 1;
    this.atlas.configure({
      deviceCellWidth: metrics.deviceCellWidth,
      deviceCellHeight: metrics.deviceCellHeight,
      textBaselineY: metrics.textBaselineY,
      fontKey: `${this.options.fontFamily}|${metrics.deviceFontSize}`,
    });
  }

  get contextLost(): boolean {
    return this.lost;
  }

  paint(rows: readonly GhosttyRenderRow[], colors: SnapshotColors): boolean {
    const metrics = this.metrics;
    // webglcontextlost 事件是异步派发的，rAF 可能先一步撞上已丢失的上下文。
    if (this.lost || this.gl.isContextLost()) {
      this.lost = true;
      return false;
    }
    if (!metrics) {
      return true;
    }
    if (!this.collect(rows, colors, metrics)) {
      if (!this.noteAtlasReset()) {
        return false;
      }
      this.atlas.reset();
      if (!this.collect(rows, colors, metrics)) {
        return false;
      }
    }
    this.texture.sync();
    this.draw(colors);
    return true;
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.ownerDocument.fonts?.removeEventListener?.('loadingdone', this.onFontsLoaded);
    if (!this.gl.isContextLost()) {
      this.texture.dispose();
      for (const batch of Object.values(this.batches)) {
        batch.dispose();
      }
      this.programs.dispose();
      // 主动归还上下文：浏览器对同页活动 WebGL 上下文数有上限，等 GC 回收会挤掉别的面板。
      this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.rowCache = new WeakMap();
    this.atlas.reset();
    this.raster.resize(0, 0);
    this.canvas.remove();
  }

  private noteAtlasReset(): boolean {
    const now = performance.now();
    this.resets = this.resets.filter((at) => now - at < ATLAS_RESET_WINDOW_MS);
    this.resets.push(now);
    return this.resets.length <= ATLAS_RESET_LIMIT;
  }

  private collect(
    rows: readonly GhosttyRenderRow[],
    colors: SnapshotColors,
    metrics: MainLayerMetrics
  ): boolean {
    const { background, glyphs, foreground } = this.batches;
    background.begin();
    glyphs.begin();
    foreground.begin();
    for (const row of rows) {
      let instances = this.rowCache.get(row.cells);
      if (
        !instances ||
        instances.generation !== this.atlas.generation ||
        instances.colors !== colors ||
        instances.metricsVersion !== this.metricsVersion
      ) {
        const built = this.builder.build(row, colors, metrics, this.metricsVersion);
        if (!built) {
          return false;
        }
        instances = built;
        this.rowCache.set(row.cells, instances);
      }
      const offsetY = row.y * metrics.deviceCellHeight;
      background.append(instances.background, offsetY);
      glyphs.append(instances.glyphs, offsetY);
      foreground.append(instances.foreground, offsetY);
    }
    return true;
  }

  private draw(colors: SnapshotColors): void {
    const gl = this.gl;
    const { width, height } = this.canvas;
    gl.viewport(0, 0, width, height);
    const bg = colors.background;
    gl.clearColor(bg.r / 255, bg.g / 255, bg.b / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.programs.drawSolids(this.batches.background, width, height);
    this.programs.drawGlyphs(this.batches.glyphs, width, height, this.texture, this.atlas.pageSize);
    this.programs.drawSolids(this.batches.foreground, width, height);
  }
}

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|lavapipe|swrast|software|basic render/i;

// Chromium 下 failIfMajorPerformanceCaveat 不拦 ANGLE + SwiftShader，按驱动名再判一次。
export function isSoftwareRenderer(gl: WebGL2RenderingContext): boolean {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = info
    ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
    : gl.getParameter(gl.RENDERER);
  return typeof renderer === 'string' && SOFTWARE_RENDERER.test(renderer);
}

export function createWebGlMainLayer(
  options: AcceleratedLayerOptions
): AcceleratedMainLayer | null {
  const doc = options.screenElement.ownerDocument;
  const canvas = doc.createElement('canvas');
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    // 软件 GL（SwiftShader / llvmpipe，常见于无 GPU 的虚拟机、远程桌面、无头浏览器）下合成要逐帧
    // ReadPixels 回读，主线程反而被阻塞，此时直接留在 Canvas 2D。
    failIfMajorPerformanceCaveat: true,
  });
  // 测试替身或受限环境可能给出非 WebGL2 的对象：以 VAO 能力为准。
  if (!gl || typeof (gl as WebGL2RenderingContext).createVertexArray !== 'function') {
    return null;
  }
  if (isSoftwareRenderer(gl)) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  const raster = createRasterSurface(doc);
  if (!raster) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  canvas.dataset.layer = 'main-gl';
  canvas.dataset.renderer = 'webgl';
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  canvas.style.pointerEvents = 'none';
  let layer: WebGlMainLayer;
  try {
    layer = new WebGlMainLayer(canvas, gl, raster, options);
  } catch {
    raster.resize(0, 0);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  options.screenElement.insertBefore(canvas, options.before);
  return layer;
}
