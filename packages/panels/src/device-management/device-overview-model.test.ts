// 概览卡片的展示口径：窗口来源、标签取舍、路径缩写与单位分档。

import { describe, expect, test } from 'bun:test';
import type { SystemOverviewWindow, TmuxWindow } from '@vibeterm/shared';
import {
  chipCount,
  chipWindows,
  clampPercent,
  overviewWindowRows,
  resolveWindowRows,
  shortenPath,
  uptimeDuration,
  usagePercent,
} from './device-overview-model';

function overviewWindow(over: Partial<SystemOverviewWindow> = {}): SystemOverviewWindow {
  return {
    id: '@1',
    index: 0,
    name: 'api',
    customName: null,
    title: null,
    active: false,
    paneCount: 1,
    activePaneId: '%1',
    command: 'bun',
    path: '/home/alice/shop',
    ...over,
  };
}

const LIVE: TmuxWindow = {
  id: '@9',
  name: 'zsh',
  customName: '前端',
  index: 0,
  active: true,
  panes: [
    { id: '%8', windowId: '@9', index: 0, active: false, width: 80, height: 24 },
    {
      id: '%9',
      windowId: '@9',
      index: 1,
      active: true,
      width: 80,
      height: 24,
      currentCommand: 'vite',
      currentPath: '/root/web',
    },
  ],
};

describe('resolveWindowRows', () => {
  test('连着就用实时快照：自定义名优先，进程与路径取活动窗格', () => {
    expect(resolveWindowRows('connected', [LIVE], [overviewWindow()])).toEqual([
      { id: '@9', name: '前端', label: '前端', detail: 'vite ~/web', paneId: '%9', active: true },
    ]);
  });

  test('断开后留在 store 里的旧快照不可信，改用概览接口', () => {
    const rows = resolveWindowRows('disconnected', [LIVE], [overviewWindow()]);
    expect(rows?.map((row) => row.id)).toEqual(['@1']);
    expect(resolveWindowRows('disconnected', [LIVE], null)).toBeNull();
    expect(resolveWindowRows('connected', null, [])).toEqual([]);
  });

  test('进程名与窗口名相同时不重复', () => {
    expect(overviewWindowRows([overviewWindow({ name: 'bun' })])[0]?.detail).toBe('~/shop');
  });
});

test('标题与侧栏同一口径：自定义名、窗格标题、窗口名依次取；shell 标题的标签只留路径', () => {
  const [custom, titled, shell] = overviewWindowRows([
    overviewWindow({ customName: '发布', title: 'x' }),
    overviewWindow({ name: 'claude', title: '✳ 重构设备页', command: 'claude' }),
    overviewWindow({ name: 'bash', title: 'alice@build-farm: ~/code/shop' }),
  ]);
  expect(custom?.name).toBe('发布');
  expect(titled?.name).toContain('重构设备页');
  expect(titled?.detail).toBe('claude ~/shop');
  expect(shell?.name).toBe('alice@build-farm: ~/code/shop');
  expect(shell?.label).toBe('~/code/shop');
});

test('chipCount：短名最多三个，长名少摆几个，至少一个', () => {
  expect(chipCount([])).toBe(0);
  expect(chipCount(['a', 'b', 'c', 'd'])).toBe(3);
  expect(chipCount(['前端', '日志', '数据库'])).toBe(3);
  expect(chipCount(['edge-host-1', 'edge-host-2', 'edge-host-3'])).toBe(2);
  expect(chipCount(['a-very-long-window-title', 'another-very-long-title'])).toBe(1);
});

test('chipWindows：当前窗口在最前，其余按 tmux 顺序，最多三个', () => {
  const rows = overviewWindowRows(
    ['a', 'b', 'c', 'd'].map((id) => overviewWindow({ id, active: id === 'c' }))
  );
  expect(chipWindows(rows).map((row) => row.id)).toEqual(['c', 'a', 'b']);
});

test('shortenPath：家目录写成 ~，层级多时折叠中间', () => {
  expect(shortenPath('/home/alice')).toBe('~');
  expect(shortenPath('/Users/alice/code/shop')).toBe('~/code/shop');
  expect(shortenPath('/home/alice/a/b/c/d')).toBe('~/…/c/d');
  expect(shortenPath('/rootfs/data')).toBe('/rootfs/data');
  expect(shortenPath('/')).toBe('/');
});

test('百分比取整并夹在 0–100，测不出为 null', () => {
  expect(usagePercent({ totalBytes: 200, usedBytes: 171 })).toBe(86);
  expect(usagePercent({ totalBytes: 0, usedBytes: 0 })).toBeNull();
  expect(clampPercent(120)).toBe(100);
  expect(clampPercent(null)).toBeNull();
});

test('uptimeDuration 只取最大一档', () => {
  expect(uptimeDuration(5)).toEqual({ key: 'nodes.badge.durationMinutes', value: 1 });
  expect(uptimeDuration(7200)).toEqual({ key: 'nodes.badge.durationHours', value: 2 });
  expect(uptimeDuration(86400 * 12)).toEqual({ key: 'nodes.badge.durationDays', value: 12 });
});
