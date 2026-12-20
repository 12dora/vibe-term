import { describe, expect, test } from 'bun:test';
import type { FileErrorCode } from '@vibeterm/shared';
import { codeError, parseRangeHeader } from './file-http';

describe('parseRangeHeader', () => {
  test('无 Range 表示整文件', () => {
    expect(parseRangeHeader(null, 10)).toBeNull();
  });

  test('闭区间 bytes=a-b 是半开 [start, end)', () => {
    expect(parseRangeHeader('bytes=0-2', 10)).toEqual({ start: 0, end: 3 });
    expect(parseRangeHeader('bytes=2-4', 5)).toEqual({ start: 2, end: 5 });
    expect(parseRangeHeader('bytes=0-0', 5)).toEqual({ start: 0, end: 1 });
  });

  test('开尾 bytes=a- 与后缀 bytes=-n', () => {
    expect(parseRangeHeader('bytes=2-', 5)).toEqual({ start: 2, end: 5 });
    expect(parseRangeHeader('bytes=-2', 5)).toEqual({ start: 3, end: 5 });
  });

  test('合法单段起点落在 EOF 及之后才是 unsatisfiable', () => {
    expect(parseRangeHeader('bytes=5-6', 5)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=5-', 5)).toBe('unsatisfiable');
  });

  test('畸形或不支持的 Range 忽略（整文件）', () => {
    expect(parseRangeHeader('bytes=4-1', 5)).toBeNull();
    expect(parseRangeHeader('bytes=', 5)).toBeNull();
    expect(parseRangeHeader('bytes=0-1,2-3', 5)).toBeNull();
    expect(parseRangeHeader('bytes=abc', 5)).toBeNull();
    expect(parseRangeHeader('items=0-1', 5)).toBeNull();
  });

  test('空文件上的任何 Range 忽略（整文件）', () => {
    expect(parseRangeHeader('bytes=0-2', 0)).toBeNull();
    expect(parseRangeHeader('bytes=0-', 0)).toBeNull();
    expect(parseRangeHeader('bytes=-1', 0)).toBeNull();
  });

  test('end 超出文件尾时截到 size', () => {
    expect(parseRangeHeader('bytes=0-999', 5)).toEqual({ start: 0, end: 5 });
  });
});

describe('codeError', () => {
  test('已知错误码返回对应 HTTP 状态码与 JSON 载荷', async () => {
    const res = codeError('not_found', 'missing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found', code: 'not_found', detail: 'missing' });
  });

  test('意外键与 Object.prototype 键安全回落 500', () => {
    for (const bad of ['unexpected', 'toString', 'constructor', '__proto__']) {
      const res = codeError(bad as unknown as FileErrorCode);
      expect(res.status).toBe(500);
    }
  });
});
