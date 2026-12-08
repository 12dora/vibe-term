import { describe, expect, test } from 'bun:test';
import {
  resolveDeviceDefaultSelection,
  resolvePendingCreationAction,
  resolveRouteTarget,
} from './selection-recovery';

const windows = [
  {
    id: '@1',
    active: false,
    panes: [{ id: '%1', active: false }],
  },
  {
    id: '@2',
    active: true,
    panes: [
      { id: '%2', active: false },
      { id: '%3', active: true },
    ],
  },
];

describe('resolveDeviceDefaultSelection', () => {
  test('selects the active pane only for a device-only route', () => {
    expect(resolveDeviceDefaultSelection({ windows })).toEqual({
      windowId: '@2',
      paneId: '%3',
    });
  });

  test('leaves a window-only route to that window resolver', () => {
    expect(resolveDeviceDefaultSelection({ windows, routeWindowId: '@1' })).toBeNull();
  });

  test('falls back to the first usable device window', () => {
    expect(
      resolveDeviceDefaultSelection({
        windows: [
          { id: '@empty', panes: [] },
          { id: '@first', panes: [{ id: '%first' }] },
        ],
      })
    ).toEqual({ windowId: '@first', paneId: '%first' });
  });
});

describe('resolveRouteTarget', () => {
  test('stays while an empty snapshot is not a confirmed destruction', () => {
    expect(
      resolveRouteTarget({
        windows: [],
        routeWindowId: '@2',
        routePaneId: '%3',
        settledMissing: false,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('leaves the device when every window is gone', () => {
    expect(
      resolveRouteTarget({
        windows: [],
        routeWindowId: '@2',
        routePaneId: '%3',
        settledMissing: true,
      })
    ).toEqual({ kind: 'leave-device' });
  });

  test('stays while a missing route window is still within the settle grace', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@999',
        routePaneId: '%999',
        settledMissing: false,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('recovers a settled missing window to the snapshot active pane', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@999',
        routePaneId: '%999',
        settledMissing: true,
      })
    ).toEqual({ kind: 'navigate', windowId: '@2', paneId: '%3' });
  });

  test('recovers a settled missing window to the first usable pane without active flags', () => {
    expect(
      resolveRouteTarget({
        windows: [
          { id: '@empty', panes: [] },
          { id: '@first', panes: [{ id: '%first' }] },
        ],
        routeWindowId: '@missing',
        routePaneId: '%missing',
        settledMissing: true,
      })
    ).toEqual({ kind: 'navigate', windowId: '@first', paneId: '%first' });
  });

  test('stays when a settled missing window leaves no pane to select', () => {
    expect(
      resolveRouteTarget({
        windows: [{ id: '@empty', active: true, panes: [] }],
        routeWindowId: '@missing',
        routePaneId: '%missing',
        settledMissing: true,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('completes a window-only route with the active pane', () => {
    expect(resolveRouteTarget({ windows, routeWindowId: '@2', settledMissing: false })).toEqual({
      kind: 'navigate',
      windowId: '@2',
      paneId: '%3',
    });
  });

  test('stays when the routed pane is present', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@2',
        routePaneId: '%2',
        settledMissing: true,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('follows a pane that was moved to another window', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@2',
        routePaneId: '%1',
        settledMissing: false,
      })
    ).toEqual({ kind: 'navigate', windowId: '@1', paneId: '%1' });
  });

  test('follows a pane joined into another window even after its own window vanished', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@gone',
        routePaneId: '%2',
        settledMissing: true,
      })
    ).toEqual({ kind: 'navigate', windowId: '@2', paneId: '%2' });
  });

  test('keeps a not-yet-visible pane during the settle grace', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@2',
        routePaneId: '%404',
        settledMissing: false,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('falls back to the window active pane once the missing pane settles', () => {
    expect(
      resolveRouteTarget({
        windows,
        routeWindowId: '@2',
        routePaneId: '%404',
        settledMissing: true,
      })
    ).toEqual({ kind: 'navigate', windowId: '@2', paneId: '%3' });
  });

  test('stays when the routed window has no pane to fall back to', () => {
    expect(
      resolveRouteTarget({
        windows: [{ id: '@empty', active: true, panes: [] }],
        routeWindowId: '@empty',
        routePaneId: '%404',
        settledMissing: true,
      })
    ).toEqual({ kind: 'stay' });
  });
});

// tmux active 只是数据：别的客户端（标签页、手机、CLI）或重连后快照里的 active 变化，
// 都不能把本页路由挪走；只有确认销毁才回落，回落目标才参考 active。
describe('tmux active never moves the route', () => {
  // 本页停在 @1/%1；tmux 的 active 已被别处切到 @2/%3
  const activeElsewhere = windows;

  test("another client's select-window/select-pane keeps the route", () => {
    for (const settledMissing of [false, true]) {
      expect(
        resolveRouteTarget({
          windows: activeElsewhere,
          routeWindowId: '@1',
          routePaneId: '%1',
          settledMissing,
        })
      ).toEqual({ kind: 'stay' });
    }
  });

  test('a post-reconnect snapshot with a different active keeps the route', () => {
    const afterReconnect = [
      { id: '@1', active: false, panes: [{ id: '%1', active: true }] },
      { id: '@2', active: true, panes: [{ id: '%3', active: true }] },
    ];
    expect(
      resolveRouteTarget({
        windows: afterReconnect,
        routeWindowId: '@1',
        routePaneId: '%1',
        settledMissing: false,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('a routed pane transiently absent from the snapshot keeps the route until confirmed', () => {
    expect(
      resolveRouteTarget({
        windows: [{ id: '@1', panes: [{ id: '%9' }] }, ...activeElsewhere.slice(1)],
        routeWindowId: '@1',
        routePaneId: '%1',
        settledMissing: false,
      })
    ).toEqual({ kind: 'stay' });
  });

  test('a confirmed close of the routed pane still falls back', () => {
    expect(
      resolveRouteTarget({
        windows: [{ id: '@1', panes: [{ id: '%9' }] }, ...activeElsewhere.slice(1)],
        routeWindowId: '@1',
        routePaneId: '%1',
        settledMissing: true,
      })
    ).toEqual({ kind: 'navigate', windowId: '@1', paneId: '%9' });
    expect(
      resolveRouteTarget({
        windows: activeElsewhere.slice(1),
        routeWindowId: '@1',
        routePaneId: '%1',
        settledMissing: true,
      })
    ).toEqual({ kind: 'navigate', windowId: '@2', paneId: '%3' });
  });
});

describe('resolvePendingCreationAction', () => {
  // 发起时已知 @1/@2，tmux active 在 @2（陈旧，或被其他客户端切过去）
  const before = windows;
  const pendingWindow = { kind: 'window' as const, at: 1000, knownWindowIds: ['@1', '@2'] };

  test('clears an expired pending creation', () => {
    expect(
      resolvePendingCreationAction({
        pending: pendingWindow,
        now: 6001,
        ttlMs: 5000,
        windows: before,
      })
    ).toEqual({ kind: 'clear' });
  });

  test('defers while no snapshot has arrived', () => {
    expect(
      resolvePendingCreationAction({
        pending: pendingWindow,
        now: 2000,
        ttlMs: 5000,
        windows: undefined,
      })
    ).toEqual({ kind: 'defer', delayMs: 4000 });
  });

  test('defers on a stale other-window active before the new window shows up', () => {
    expect(
      resolvePendingCreationAction({
        pending: pendingWindow,
        now: 2000,
        ttlMs: 5000,
        windows: before,
      })
    ).toEqual({ kind: 'defer', delayMs: 4000 });
  });

  test("ignores another client's select during the pending window", () => {
    const selectedElsewhere = [
      { id: '@1', active: true, panes: [{ id: '%1', active: true }] },
      { id: '@2', active: false, panes: [{ id: '%2' }, { id: '%3' }] },
    ];
    expect(
      resolvePendingCreationAction({
        pending: pendingWindow,
        now: 2000,
        ttlMs: 5000,
        windows: selectedElsewhere,
      })
    ).toEqual({ kind: 'defer', delayMs: 4000 });
  });

  test("this page's own createWindow navigates to the window id it did not know", () => {
    const after = [
      ...before,
      { id: '@7', active: false, panes: [{ id: '%7' }, { id: '%8', active: true }] },
    ];
    expect(
      resolvePendingCreationAction({
        pending: pendingWindow,
        now: 2000,
        ttlMs: 5000,
        windows: after,
      })
    ).toEqual({ kind: 'follow', windowId: '@7', paneId: '%8' });
  });

  test('a new window without an active flag falls back to its first pane', () => {
    const after = [...before, { id: '@7', panes: [{ id: '%7' }] }];
    expect(
      resolvePendingCreationAction({
        pending: pendingWindow,
        now: 2000,
        ttlMs: 5000,
        windows: after,
      })
    ).toEqual({ kind: 'follow', windowId: '@7', paneId: '%7' });
  });

  test("this page's own split selects the new pane in the split window", () => {
    const pendingPane = { kind: 'pane' as const, at: 1000, windowId: '@1', knownPaneIds: ['%1'] };
    expect(
      resolvePendingCreationAction({
        pending: pendingPane,
        now: 2000,
        ttlMs: 5000,
        windows: before,
      })
    ).toEqual({ kind: 'defer', delayMs: 4000 });

    const afterSplit = [{ id: '@1', panes: [{ id: '%1' }, { id: '%9' }] }, ...before.slice(1)];
    expect(
      resolvePendingCreationAction({
        pending: pendingPane,
        now: 2000,
        ttlMs: 5000,
        windows: afterSplit,
      })
    ).toEqual({ kind: 'follow', windowId: '@1', paneId: '%9' });
  });
});
