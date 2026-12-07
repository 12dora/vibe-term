import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type AcceleratedLayerFactory,
  loadAcceleratedLayerWith,
  resetAcceleratedLayerStateForTest,
} from './accelerated-layer';

const previousWebGl = globalThis.WebGL2RenderingContext;
const previousDocument = (globalThis as { document?: unknown }).document;

beforeEach(() => {
  resetAcceleratedLayerStateForTest();
  (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext = () => {};
  (globalThis as { document?: unknown }).document = {};
});
afterEach(() => {
  resetAcceleratedLayerStateForTest();
  (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext = previousWebGl;
  (globalThis as { document?: unknown }).document = previousDocument;
});

describe('loadAcceleratedLayerWith 动态 import 失败', () => {
  test('chunk 加载失败返回 null 且不缓存：下一次调用重新 import 并拿到工厂', async () => {
    const factory: AcceleratedLayerFactory = () => null;
    let attempts = 0;
    const importer = () => {
      attempts += 1;
      return attempts === 1
        ? Promise.reject(new Error('chunk download failed'))
        : Promise.resolve({ createWebGlMainLayer: factory });
    };

    expect(await loadAcceleratedLayerWith(importer)).toBeNull();
    expect(await loadAcceleratedLayerWith(importer)).toBe(factory);
    expect(attempts).toBe(2);
    expect(await loadAcceleratedLayerWith(importer)).toBe(factory);
    expect(attempts).toBe(2);
  });
});
