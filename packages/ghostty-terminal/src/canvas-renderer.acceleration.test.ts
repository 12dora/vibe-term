import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type AcceleratedLayerFactory,
  type AcceleratedLayerOptions,
  type AcceleratedMainLayer,
  acceleratedLayerAvailable,
  loadAcceleratedLayer,
} from './accelerated-layer';
import { CanvasRenderer } from './canvas-renderer';
import type { GhosttyRenderRow, GhosttyRenderSnapshotMeta, GhosttyTheme } from './types';
import { isSoftwareRenderer } from './webgl-renderer';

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
  width = 0;
  height = 0;
  readonly ctx = new FakeCtx();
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
  constructor(readonly options: AcceleratedLayerOptions) {}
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
  previousDocument = (globalThis as { document?: unknown }).document;
  previousDpr = (globalThis as { devicePixelRatio?: unknown }).devicePixelRatio;
  (globalThis as { devicePixelRatio?: number }).devicePixelRatio = 1;
  (globalThis as { document?: unknown }).document = { createElement: () => new FakeCanvas() };
});

afterEach(() => {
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
  renderer.setRepaintHandler(() => {
    repaints += 1;
    renderer.render({ meta: meta('clean'), rows: rows(), cellDimensions: CELL, forceFull: true });
  });
  const main = screen.children[0];
  await Promise.resolve();
  await Promise.resolve();
  return { renderer, layers, main, repaints: () => repaints };
}

describe('主层选择与回退', () => {
  test('GPU 工厂到达后接管主层：2D 主画布缩成 1×1，整屏重画交给 GPU', async () => {
    const { renderer, layers, main, repaints } = await setup((options) => new FakeLayer(options));
    expect(renderer.backend).toBe('webgl');
    expect(repaints()).toBe(1);
    expect(main.width).toBe(1);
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
    renderer.render({ meta: meta('partial'), rows: rows(), cellDimensions: CELL });
    expect(renderer.backend).toBe('canvas2d');
    expect(main.ctx.texts).toEqual(['a']);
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
      isSoftwareRenderer(
        fakeGl('ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)')
      )
    ).toBeFalse();
    expect(isSoftwareRenderer(fakeGl('WebKit WebGL', false))).toBeFalse();
  });
});
