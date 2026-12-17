import { expect, test } from 'bun:test';
import { windowMemoryInUse } from './window-memory';

test('窗口占用扣除缓存，兼容旧节点且不低于零', () => {
  expect(windowMemoryInUse({ current: 100 })).toBe(100);
  expect(windowMemoryInUse({ current: 100, cache: 40 })).toBe(60);
  expect(windowMemoryInUse({ current: 100, cache: 120 })).toBe(0);
});
