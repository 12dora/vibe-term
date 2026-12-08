// useOwnCreationFollow 的 effect 主体接真实 store：本页 createWindow / splitPane 记账 →
// 快照更新 → applyOwnCreationFollow 决定导航与清账。bun test 无 DOM，按 effect 的调用方式
// 手工驱动（每次快照变化调用一次），计时器由测试接管。

import { describe, expect, test } from 'bun:test';
import type { TmuxWindow } from '@vibeterm/shared';
import { createAppRuntime } from '@vibeterm/stores';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import { type GatewayTransportCommand, createSharedGatewayTransport } from '@vibeterm/ws-client';
import { PENDING_CREATION_TTL_MS, applyOwnCreationFollow } from './use-own-creation-follow';

installWindowStorage();

const DEVICE = 'd1';
let harnessSeq = 0;

function pane(id: string, windowId: string, active = false) {
  return { id, windowId, index: 0, active, width: 80, height: 24 };
}

function win(id: string, paneIds: string[], active = false): TmuxWindow {
  return {
    id,
    name: id,
    index: 0,
    active,
    panes: paneIds.map((paneId, index) => pane(paneId, id, active && index === 0)),
  };
}

function createHarness(initial: TmuxWindow[]) {
  const commands: GatewayTransportCommand[] = [];
  const transport = createSharedGatewayTransport({
    initialState: 'READY',
    onCommand: (command) => {
      commands.push(command);
    },
  });
  const runtime = createAppRuntime({ transport, storagePrefix: `own-creation-${harnessSeq++}:` });
  const store = runtime.stores.tmux;
  let windows = initial;
  const setWindows = (next: TmuxWindow[]) => {
    windows = next;
    store.setState((prev) => ({
      snapshots: {
        ...prev.snapshots,
        [DEVICE]: { deviceId: DEVICE, session: { id: '$1', name: 's', windows } },
      } as typeof prev.snapshots,
    }));
  };
  setWindows(initial);

  const navigations: Array<[string, string, string]> = [];
  const timers: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
  let cleanup: (() => void) | undefined;

  // 等价于 effect 依赖（pending / windows）变化后的一次提交：先跑上一次的清理，再跑主体
  const commit = (now: number) => {
    cleanup?.();
    cleanup = undefined;
    const pending = store.getState().pendingCreation[DEVICE];
    if (!pending) return;
    cleanup = applyOwnCreationFollow({
      deviceId: DEVICE,
      pending,
      windows,
      now,
      navigateToPane: (deviceId, windowId, paneId) => {
        navigations.push([deviceId, windowId, paneId]);
      },
      clearPending: () => store.getState().clearPendingCreation(DEVICE),
      schedule: (callback, delayMs) => {
        const timer = { callback, delayMs, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    });
  };

  return { store, commands, navigations, timers, setWindows, commit };
}

describe('applyOwnCreationFollow', () => {
  test('own createWindow follows the new window id even when tmux active points elsewhere', () => {
    const h = createHarness([win('@1', ['%1']), win('@2', ['%2'], true)]);
    const pendingAt = Date.now();
    h.store.getState().createWindow(DEVICE);
    expect(h.commands.some((command) => command.type === 'create-window')).toBe(true);

    // 发起后、新窗口入快照前：active 仍是别的窗口（陈旧 / 被其他客户端切走）→ 等
    h.commit(pendingAt + 100);
    expect(h.navigations).toEqual([]);
    expect(h.store.getState().pendingCreation[DEVICE]).toBeDefined();

    // 其他客户端在等待期间切到 @1：仍然不是新对象 → 继续等
    h.setWindows([win('@1', ['%1'], true), win('@2', ['%2'])]);
    h.commit(pendingAt + 200);
    expect(h.navigations).toEqual([]);

    // 新窗口 @7 出现（tmux active 仍在 @1）→ 跳到 @7
    h.setWindows([win('@1', ['%1'], true), win('@2', ['%2']), win('@7', ['%7'])]);
    h.commit(pendingAt + 300);
    expect(h.navigations).toEqual([[DEVICE, '@7', '%7']]);
    expect(h.store.getState().pendingCreation[DEVICE]).toBeUndefined();
  });

  test('own split navigates to the new pane of the split window', () => {
    const h = createHarness([win('@1', ['%1'], true), win('@2', ['%2'])]);
    const pendingAt = Date.now();
    h.store.getState().splitPane(DEVICE, '%1', 'right');

    h.commit(pendingAt + 100);
    expect(h.navigations).toEqual([]);

    h.setWindows([win('@1', ['%1', '%5'], true), win('@2', ['%2'])]);
    h.commit(pendingAt + 200);
    expect(h.navigations).toEqual([[DEVICE, '@1', '%5']]);
    expect(h.store.getState().pendingCreation[DEVICE]).toBeUndefined();
  });

  test('an unfulfilled creation is dropped at the ttl without navigating', () => {
    const h = createHarness([win('@1', ['%1'], true)]);
    const pendingAt = Date.now();
    h.store.getState().createWindow(DEVICE);

    h.commit(pendingAt + 1000);
    const timer = h.timers.at(-1);
    expect(timer?.delayMs).toBeLessThanOrEqual(PENDING_CREATION_TTL_MS - 1000 + 50);
    timer?.callback();
    expect(h.store.getState().pendingCreation[DEVICE]).toBeUndefined();

    h.setWindows([win('@1', ['%1'], true), win('@9', ['%9'])]);
    h.commit(pendingAt + 2000);
    expect(h.navigations).toEqual([]);
  });
});
