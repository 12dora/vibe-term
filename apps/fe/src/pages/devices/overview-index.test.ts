// 概览的计数、搜索与筛选：名字来自各卡片的上报。

import { describe, expect, test } from 'bun:test';
import type { NodeDeviceGroupEntry } from './node-group-state';
import {
  createOverviewIndex,
  isOfflineNode,
  matchesOverview,
  overviewCounts,
} from './overview-index';

function node(id: string, over: Partial<NodeDeviceGroupEntry> = {}): NodeDeviceGroupEntry {
  return {
    id,
    runtimeNodeId: id,
    name: id,
    online: true,
    loggedIn: true,
    isSelf: false,
    inventory: null,
    reach: null,
    rttMs: null,
    lastSeenAt: null,
    ...over,
  };
}

describe('createOverviewIndex', () => {
  test('上报换新快照并通知；撤销最后一台设备时节点一并消失，重复撤销不再通知', () => {
    const index = createOverviewIndex();
    let notified = 0;
    index.subscribe(() => {
      notified += 1;
    });
    const before = index.getSnapshot();
    index.report('a', 'd1', { name: 'dev', windows: ['build'] });
    expect(index.getSnapshot()).not.toBe(before);
    index.report('a', 'd1', null);
    expect(index.getSnapshot().size).toBe(0);
    index.report('a', 'd1', null);
    expect(notified).toBe(2);
  });
});

describe('计数与匹配', () => {
  const index = createOverviewIndex();
  index.report('alpha', 'd1', { name: 'db-replica', windows: ['Unit Tests', 'logs'] });
  index.report('beta', 'd2', { name: 'disk', windows: null });
  const snapshot = index.getSnapshot();
  const alpha = node('alpha');
  const beta = node('beta', { online: false });
  const pending = node('gamma', { online: false, pending: true });

  test('窗口数未知的设备不计入；待同步的节点不算在线', () => {
    expect(overviewCounts([alpha, beta, pending], snapshot)).toEqual({
      total: 3,
      online: 1,
      windows: 2,
    });
  });

  test('按机器名、设备名、窗口名匹配，不分大小写', () => {
    const find = (query: string) =>
      [alpha, beta].filter((n) => matchesOverview(n, snapshot, { query, filter: 'all' }));
    expect(find(' unit ')).toEqual([alpha]);
    expect(find('REPLICA')).toEqual([alpha]);
    expect(find('bet')).toEqual([beta]);
    expect(find('')).toEqual([alpha, beta]);
    expect(find('nothing')).toEqual([]);
  });

  test('待同步的节点画占位，既不在「在线」也不在「离线」里', () => {
    const shown = (filter: 'all' | 'online' | 'offline') =>
      [alpha, beta, pending].filter((n) => matchesOverview(n, snapshot, { query: '', filter }));
    expect(shown('all')).toHaveLength(3);
    expect(shown('online')).toEqual([alpha]);
    expect(shown('offline')).toEqual([beta]);
    expect(isOfflineNode(pending)).toBe(false);
  });

  test('升级重启中的节点仍按在线显示与计数', () => {
    const restarting = node('delta', { online: false, restarting: true });
    expect(isOfflineNode(restarting)).toBe(false);
    expect(matchesOverview(restarting, snapshot, { query: '', filter: 'online' })).toBe(true);
    expect(overviewCounts([restarting], snapshot).online).toBe(1);
  });
});
