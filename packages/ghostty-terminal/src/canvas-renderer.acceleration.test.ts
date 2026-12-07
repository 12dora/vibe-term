import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type AcceleratedLayerFactory,
  type AcceleratedLayerOptions,
  type AcceleratedMainLayer,
  acceleratedLayerAvailable,
  loadAcceleratedLayer,
  resetAcceleratedLayerStateForTest,
} from './accelerated-layer';
import { CanvasRenderer } from './canvas-renderer';
import type { GhosttyRenderRow, GhosttyRenderSnapshotMeta, GhosttyTheme } from './types';
import { fontsAffectFamily, isSoftwareRenderer } from './webgl-renderer';

const CELL = { width: 10, height: 20 };

class FakeCtx {
  fillStyle = '';
  font = '';
  textBaseline = 'top';
  imageSmoothingEnabled = false;
  globalAlpha = 1;
  texts: string[] = [];
  setTransform(): void {}
  clearRect(): void {}
  fillRect(): void {}
  fillText(text: string): void {
    this.texts.push(text);
  }
  measureText() {
    return { fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3, width: 6 };
  }
}

class FakeCanvas {
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  sizeWrites = 0;
  private w = 0;
  private h = 0;
  readonly ctx = new FakeCtx();
  get width(): number {
    return this.w;
  }
  set width(value: number) {
    this.w = value;
    this.sizeWrites += 1;
  }
  get height(): number {
    return this.h;
  }
  set height(value: number) {
    this.h = value;
    this.sizeWrites += 1;
  }
  getContext(): FakeCtx {
    return this.ctx;
  }
  remove(): void {}
}

class FakeScreen {
  style: Record<string, string> = {};
  children: FakeCanvas[] = [];
  appendChild(child: FakeCanvas): void {
    this.children.push(child);
  }
}

class FakeLayer implements AcceleratedMainLayer {
  readonly canvas = new FakeCanvas() as unknown as HTMLCanvasElement;
  paints: number[][] = [];
  resizes = 0;
  disposed = false;
  result = true;
  contextLost = false;
  constructor(
    readonly options: AcceleratedLayerOptions,
    // 浏览器新建 <canvas> 的默认位图尺寸是 300×150。
    initialSize: { width: number; height: number } = { width: 0, height: 0 }
  ) {
    this.canvas.width = initialSize.width;
    this.canvas.height = initialSize.height;
  }
  resize(size: { width: number; height: number }): void {
    this.canvas.width = size.width;
    this.canvas.height = size.height;
    this.resizes += 1;
  }
  paint(rows: readonly GhosttyRenderRow[]): boolean {
    this.paints.push(rows.map((row) => row.y));
    return this.result;
  }
  dispose(): void {
    this.disposed = true;
  }
}

function meta(dirty: GhosttyRenderSnapshotMeta['dirty'] = 'partial'): GhosttyRenderSnapshotMeta {
  return {
    cols: 4,
    rows: 2,
    dirty,
    colors: {
      background: { r: 0, g: 0, b: 0 },
      foreground: { r: 200, g: 200, b: 200 },
      cursor: null,
      palette: [],
    },
    cursor: {
      style: 'block',
      visible: false,
      blinking: false,
      passwordInput: false,
      x: null,
      y: null,
      wideTail: false,
    },
  };
}

function rows(): GhosttyRenderRow[] {
  const cell = {
    x: 0,
    text: 'a',
    codepoints: [0x61],
    widthKind: 'narrow' as const,
    hasText: true,
    hasHyperlink: false,
    fgColor: null,
    bgColor: null,
    style: {
      bold: false,
      italic: false,
      faint: false,
      blink: false,
      inverse: false,
      invisible: false,
      strikethrough: false,
      overline: false,
      underline: 0,
    },
  };
  return [
    { y: 0, dirty: true, wrap: false, wrapContinuation: false, text: 'a', cells: [cell] },
    { y: 1, dirty: false, wrap: false, wrapContinuation: false, text: '', cells: [] },
  ];
}

let previousDocument: unknown;
let previousDpr: unknown;

beforeEach(() => {
  resetAcceleratedLayerStateForTest();
  previousDocument = (globalThis as { document?: unknown }).document;
  previousDpr = (globalThis as { devicePixelRatio?: unknown }).devicePixelRatio;
  (globalThis as { devicePixelRatio?: number }).devicePixelRatio = 1;
  (globalThis as { document?: unknown }).document = { createElement: () => new FakeCanvas() };
});

afterEach(() => {
  resetAcceleratedLayerStateForTest();
  (globalThis as { document?: unknown }).document = previousDocument;
  (globalThis as { devicePixelRatio?: unknown }).devicePixelRatio = previousDpr;
});

async function setup(factory: AcceleratedLayerFactory | null) {
  const layers: FakeLayer[] = [];
  const wrapped: AcceleratedLayerFactory | null = factory
    ? (options) => {
        const layer = factory(options) as FakeLayer | null;
        if (layer) layers.push(layer);
        return layer;
      }
    : null;
  const screen = new FakeScreen();
  const renderer = new CanvasRenderer({
    screenElement: screen as unknown as HTMLElement,
    theme: { selectionBackground: 'rgba(0,0,0,0)', foreground: '#fff' } as GhosttyTheme,
    fontFamily: 'mono',
    fontSize: 13,
    acceleration: () => Promise.resolve(wrapped),
  });
  let repaints = 0;
  const deferredRepaints: boolean[] = [];
  renderer.setRepaintHandler((urgent) => {
    if (!urgent) {
      deferredRepaints.push(urgent);
      return;
    }
    repaints += 1;
    renderer.render({ meta: meta('clean'), rows: rows(), cellDimensions: CELL, forceFull: true });
  });
  const main = screen.children[0];
  await Promise.resolve();
  await Promise.resolve();
  return {
    renderer,
    layers,
    main,
    link: screen.children[1],
    repaints: () => repaints,
    deferredRepaints,
  };
}

async function setupDeferred(
  factory: AcceleratedLayerFactory,
  grid: { meta: GhosttyRenderSnapshotMeta; cellDimensions: { width: number; height: number } } = {
    meta: meta('clean'),
    cellDimensions: CELL,
  }
) {
  const layers: FakeLayer[] = [];
  let resolve: (factory: AcceleratedLayerFactory) => void = () => {};
  const screen = new FakeScreen();
  const renderer = new CanvasRenderer({
    screenElement: screen as unknown as HTMLElement,
    theme: { selectionBackground: 'rgba(0,0,0,0)', foreground: '#fff' } as GhosttyTheme,
    fontFamily: 'mono',
    fontSize: 13,
    acceleration: () =>
      new Promise((done) => {
        resolve = done;
      }),
  });
  renderer.setRepaintHandler(() => {
    renderer.render({
      ...grid,
      meta: { ...grid.meta, dirty: 'clean' },
      rows: rows(),
      forceFull: true,
    });
  });
  return {
    renderer,
    layers,
    main: screen.children[0],
    link: screen.children[1],
    arrive: async () => {
      resolve((options) => {
        const layer = factory(options) as FakeLayer | null;
        if (layer) layers.push(layer);
        return layer;
      });
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe('主层选择与回退', () => {
  test('GPU 工厂到达后接管主层：2D 主画布缩成 1×1，整屏重画交给 GPU', async () => {
    const { renderer, layers, main, repaints } = await setup((options) => new FakeLayer(options));
    expect(renderer.backend).toBe('webgl');
    expect(repaints()).toBe(1);
    expect(main.width).toBe(0);
    expect(main.style.visibility).toBe('hidden');
    expect(layers[0].paints).toEqual([[0, 1]]);
    expect(layers[0].canvas.width).toBe(40);

    renderer.render({ meta: meta('partial'), rows: rows(), cellDimensions: CELL });
    expect(layers[0].paints).toHaveLength(2);
    expect(renderer.getDebugState().lastDrawnRows).toEqual([0]);
    expect(main.ctx.texts).toEqual([]);
  });

  test('无 GPU（工厂为 null 或创建失败）时一直走 Canvas 2D', async () => {
    const none = await setup(null);
    none.renderer.render({ meta: meta('full'), rows: rows(), cellDimensions: CELL });
    expect(none.renderer.backend).toBe('canvas2d');
    expect(none.main.ctx.texts).toEqual(['a']);

    const failing = await setup(() => null);
    expect(failing.renderer.backend).toBe('canvas2d');
    expect(failing.repaints()).toBe(0);
  });

  test('上下文丢失：释放 GPU 层、回到 2D 并整屏重画，之后不再尝试 GPU', async () => {
    const { renderer, layers, main, repaints } = await setup((options) => new FakeLayer(options));
    layers[0].contextLost = true;
    layers[0].options.onLost();
    expect(layers[0].disposed).toBeTrue();
    expect(renderer.backend).toBe('canvas2d');
    expect(repaints()).toBe(2);
    expect(main.style.visibility).toBe('');
    expect(main.width).toBe(40);
    expect(main.ctx.texts).toEqual(['a']);

    renderer.setSuspended(true);
    renderer.setSuspended(false);
    expect(layers).toHaveLength(1);
  });

  test('GPU 本帧画不出（图集反复溢出）：同一帧改由 2D 画完', async () => {
    const { renderer, layers, main } = await setup((options) => new FakeLayer(options));
    layers[0].result = false;
    const framesBefore = renderer.getDebugState().frameCount;
    renderer.render({ meta: meta('partial'), rows: rows(), cellDimensions: CELL });
    expect(renderer.backend).toBe('canvas2d');
    expect(main.ctx.texts).toEqual(['a']);
    expect(main.width).toBe(40);
    // 不重入 render()：帧计数只走一步。
    expect(renderer.getDebugState().frameCount).toBe(framesBefore + 1);
    expect(renderer.getDebugState().lastDrawnRows).toEqual([0, 1]);
  });

  test('目标尺寸恰为新画布默认 300×150 时，GPU 层启用即按网格定尺寸，不会黑屏', async () => {
    const cell = { width: 10, height: 15 };
    const grid = { ...meta('full'), cols: 30, rows: 10 };
    const harness = await setupDeferred(
      (options) => new FakeLayer(options, { width: 300, height: 150 }),
      { meta: grid, cellDimensions: cell }
    );
    harness.renderer.render({ meta: grid, rows: rows(), cellDimensions: cell });
    await harness.arrive();
    expect(harness.renderer.backend).toBe('webgl');
    expect(harness.layers[0].resizes).toBe(1);

    harness.renderer.render({
      meta: { ...grid, dirty: 'partial' },
      rows: rows(),
      cellDimensions: cell,
    });
    expect(harness.layers[0].resizes).toBe(1);
    expect(harness.layers[0].paints).toHaveLength(2);
    expect(harness.renderer.getDebugState().lastDrawnRows).toEqual([0]);
  });

  test('启用 / 挂起恢复 / 回退都不重设辅助层位图（链接下划线不被擦掉）', async () => {
    const harness = await setupDeferred((options) => new FakeLayer(options));
    harness.renderer.render({ meta: meta('full'), rows: rows(), cellDimensions: CELL });
    const linkWrites = harness.link.sizeWrites;

    await harness.arrive();
    harness.renderer.setSuspended(true);
    harness.renderer.setSuspended(false);
    harness.renderer.render({
      meta: meta('clean'),
      rows: rows(),
      cellDimensions: CELL,
      forceFull: true,
    });
    harness.layers[1].result = false;
    harness.renderer.render({ meta: meta('partial'), rows: rows(), cellDimensions: CELL });

    expect(harness.renderer.backend).toBe('canvas2d');
    expect(harness.main.width).toBe(40);
    expect(harness.link.sizeWrites).toBe(linkWrites);
  });

  test('页面级熔断后，保活面板恢复时不再用缓存的工厂申请上下文', async () => {
    const parked = await setup((options) => new FakeLayer(options));
    parked.renderer.setSuspended(true);
    for (let index = 0; index < 3; index += 1) {
      const visible = await setup((options) => new FakeLayer(options));
      visible.layers[0].contextLost = true;
      visible.layers[0].options.onLost();
    }
    parked.renderer.setSuspended(false);
    expect(parked.layers).toHaveLength(1);
    expect(parked.renderer.backend).toBe('canvas2d');
  });

  test('paint 先于 webglcontextlost 事件发现上下文丢失，同样计入熔断', async () => {
    const parked = await setup((options) => new FakeLayer(options));
    parked.renderer.setSuspended(true);
    for (let index = 0; index < 3; index += 1) {
      const visible = await setup((options) => new FakeLayer(options));
      visible.layers[0].contextLost = true;
      visible.layers[0].result = false;
      visible.renderer.render({ meta: meta('partial'), rows: rows(), cellDimensions: CELL });
      expect(visible.renderer.backend).toBe('canvas2d');
    }
    parked.renderer.setSuspended(false);
    expect(parked.layers).toHaveLength(1);
  });

  test('字体到达只请求下一帧重画，不同步整屏重画', async () => {
    const { layers, repaints, deferredRepaints } = await setup((options) => new FakeLayer(options));
    const before = repaints();
    layers[0].options.requestRepaint();
    expect(repaints()).toBe(before);
    expect(deferredRepaints).toEqual([false]);
  });

  test('loadingdone 只在本终端字体栈里的字体到达时生效', () => {
    const stack = '"Geist Mono", NotoSansSymbols2VibeTerm, monospace';
    expect(fontsAffectFamily(stack, [{ family: 'Geist Mono' }])).toBeTrue();
    expect(fontsAffectFamily(stack, [{ family: '"notosanssymbols2vibeterm"' }])).toBeTrue();
    expect(fontsAffectFamily(stack, [{ family: 'Inter' }])).toBeFalse();
    expect(fontsAffectFamily(stack, [])).toBeFalse();
    expect(fontsAffectFamily(stack, undefined)).toBeTrue();
  });

  test('挂起时归还 GPU 上下文，恢复时重建', async () => {
    const { renderer, layers } = await setup((options) => new FakeLayer(options));
    renderer.setSuspended(true);
    expect(layers[0].disposed).toBeTrue();
    expect(renderer.backend).toBe('canvas2d');
    renderer.setSuspended(false);
    expect(layers).toHaveLength(2);
    expect(renderer.backend).toBe('webgl');
    renderer.render({ meta: meta('clean'), rows: rows(), cellDimensions: CELL, forceFull: true });
    expect(layers[1].paints).toEqual([[0, 1]]);
  });

  test('dispose 释放 GPU 层；加载晚于 dispose 到达时不再创建', async () => {
    const first = await setup((options) => new FakeLayer(options));
    first.renderer.dispose();
    expect(first.layers[0].disposed).toBeTrue();

    let resolve: (factory: AcceleratedLayerFactory) => void = () => {};
    const created: FakeLayer[] = [];
    const renderer = new CanvasRenderer({
      screenElement: new FakeScreen() as unknown as HTMLElement,
      theme: {} as GhosttyTheme,
      fontFamily: 'mono',
      fontSize: 13,
      acceleration: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    renderer.dispose();
    resolve((options) => {
      const layer = new FakeLayer(options);
      created.push(layer);
      return layer;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(created).toHaveLength(0);
  });

  test('缺省加载器在没有 WebGL2 的环境里直接给 null', async () => {
    expect(acceleratedLayerAvailable()).toBe(
      typeof (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext ===
        'function'
    );
    if (!acceleratedLayerAvailable()) {
      expect(await loadAcceleratedLayer()).toBeNull();
    }
  });

  test('软件 GL（SwiftShader / llvmpipe）不启用 GPU 主层', () => {
    const fakeGl = (renderer: string, debug = true) =>
      ({
        RENDERER: 0x1f01,
        getExtension: (name: string) =>
          debug && name === 'WEBGL_debug_renderer_info'
            ? { UNMASKED_RENDERER_WEBGL: 0x9246 }
            : null,
        getParameter: () => renderer,
      }) as unknown as WebGL2RenderingContext;
    expect(
      isSoftwareRenderer(
        fakeGl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')
      )
    ).toBeTrue();
    expect(isSoftwareRenderer(fakeGl('llvmpipe (LLVM 15.0.7, 256 bits)'))).toBeTrue();
    expect(
      isSoftwareRenderer(fakeGl('ANGLE (Mesa, Vulkan 1.3.255 (llvmpipe lavapipe), mesa)'))
    ).toBeTrue();
    expect(isSoftwareRenderer(fakeGl('Software Rasterizer (swrast)'))).toBeTrue();
    expect(
      isSoftwareRenderer(
        fakeGl('ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)')
      )
    ).toBeFalse();
    expect(isSoftwareRenderer(fakeGl('WebKit WebGL', false))).toBeFalse();
  });
});
