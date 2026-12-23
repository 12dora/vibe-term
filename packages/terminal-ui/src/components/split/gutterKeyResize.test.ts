import { describe, expect, test } from 'bun:test';
import { gutterKeyResize } from './gutterKeyResize';

describe('gutterKeyResize', () => {
  test('左右分隔条响应左右键，上下分隔条响应上下键', () => {
    expect(gutterKeyResize('x', 40, 'ArrowRight')).toEqual({ cols: 41 });
    expect(gutterKeyResize('x', 40, 'ArrowLeft')).toEqual({ cols: 39 });
    expect(gutterKeyResize('y', 20, 'ArrowDown')).toEqual({ rows: 21 });
    expect(gutterKeyResize('y', 20, 'ArrowUp')).toEqual({ rows: 19 });
  });

  test('另一方向的键与其他键不处理', () => {
    expect(gutterKeyResize('x', 40, 'ArrowUp')).toBeNull();
    expect(gutterKeyResize('y', 20, 'ArrowLeft')).toBeNull();
    expect(gutterKeyResize('x', 40, 'Enter')).toBeNull();
  });

  test('不小于两格', () => {
    expect(gutterKeyResize('x', 2, 'ArrowLeft')).toBeNull();
  });
});
