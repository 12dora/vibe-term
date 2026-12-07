import { describe, expect, test } from 'bun:test';
import type { AcceleratedLayerOptions } from './accelerated-layer';
import { createWebGlMainLayer } from './webgl-renderer';

const MAX_TEXTURE_SIZE = 1;
const MAX_ARRAY_TEXTURE_LAYERS = 2;
const RENDERER = 3;

type FakeGlConfig = { maxTexture: number; maxLayers: number };

function createFakeGl(config: FakeGlConfig) {
  const lost = { count: 0 };
  const gl = {
    MAX_TEXTURE_SIZE,
    MAX_ARRAY_TEXTURE_LAYERS,
    RENDERER,
    createVertexArray: () => ({}),
    getParameter: (pname: number) => {
      if (pname === MAX_TEXTURE_SIZE) return config.maxTexture;
      if (pname === MAX_ARRAY_TEXTURE_LAYERS) return config.maxLayers;
      if (pname === RENDERER) return 'ANGLE (NVIDIA)';
      return null;
    },
    getExtension: (name: string) =>
      name === 'WEBGL_lose_context'
        ? {
            loseContext: () => {
              lost.count += 1;
            },
          }
        : null,
  };
  return { gl, lost };
}

function createFakeDocument(options: { gl: unknown; raster: boolean }) {
  const rasterSizes: Array<[number, number]> = [];
  let created = 0;
  const makeCanvas = (kind: 'gl' | 'raster') => {
    const canvas = {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      width: 0,
      height: 0,
      ownerDocument: undefined as unknown,
      addEventListener: () => {},
      getContext: (type: string) => {
        if (kind === 'gl') return type === 'webgl2' ? options.gl : null;
        return options.raster ? {} : null;
      },
    };
    if (kind === 'raster') {
      let w = 0;
      let h = 0;
      Object.defineProperties(canvas, {
        width: {
          get: () => w,
          set: (v: number) => {
            w = v;
          },
        },
        height: {
          get: () => h,
          set: (v: number) => {
            h = v;
            rasterSizes.push([w, h]);
          },
        },
      });
    }
    return canvas;
  };
  const doc = {
    createElement: () => {
      created += 1;
      const canvas = makeCanvas(created === 1 ? 'gl' : 'raster');
      canvas.ownerDocument = doc;
      return canvas;
    },
  };
  const inserted: unknown[] = [];
  const layerOptions = {
    screenElement: {
      ownerDocument: doc,
      insertBefore: (node: unknown) => {
        inserted.push(node);
      },
    },
    before: {},
    fontFamily: 'monospace',
    cellStyle: () => ({}),
    onLost: () => {},
    requestRepaint: () => {},
  } as unknown as AcceleratedLayerOptions;
  return { layerOptions, rasterSizes, inserted };
}

describe('createWebGlMainLayer 失败路径', () => {
  test('2D 光栅面拿不到：释放刚建好的 WebGL 上下文并返回 null', () => {
    const { gl, lost } = createFakeGl({ maxTexture: 4096, maxLayers: 256 });
    const { layerOptions, inserted } = createFakeDocument({ gl, raster: false });

    expect(createWebGlMainLayer(layerOptions)).toBeNull();
    expect(lost.count).toBe(1);
    expect(inserted).toHaveLength(0);
  });

  for (const [name, config] of [
    ['MAX_TEXTURE_SIZE 为 0', { maxTexture: 0, maxLayers: 256 }],
    ['MAX_ARRAY_TEXTURE_LAYERS 为 0', { maxTexture: 4096, maxLayers: 0 }],
  ] as const) {
    test(`${name}（上下文创建即丢失）：构造抛错被接住，光栅面清零、上下文释放、返回 null`, () => {
      const { gl, lost } = createFakeGl(config);
      const { layerOptions, rasterSizes, inserted } = createFakeDocument({ gl, raster: true });

      expect(createWebGlMainLayer(layerOptions)).toBeNull();
      expect(lost.count).toBe(1);
      expect(rasterSizes.at(-1)).toEqual([0, 0]);
      expect(inserted).toHaveLength(0);
    });
  }
});
