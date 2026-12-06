import { describe, expect, test } from 'bun:test';
import { formatNodePaths } from './nodes-paths';

describe('formatNodePaths', () => {
  test('没有路径（缺省或空数组）打印 -', () => {
    expect(formatNodePaths({})).toBe('-');
    expect(formatNodePaths({ paths: [] })).toBe('-');
  });

  test('live 标 *，未测量的评分打印 -', () => {
    expect(
      formatNodePaths({
        paths: [
          { transport: 'dc', rttMs: 140, live: true },
          { transport: 'ws-secure', rttMs: null, live: false },
        ],
      })
    ).toBe('dc/140*  ws-secure/-');
  });
});
