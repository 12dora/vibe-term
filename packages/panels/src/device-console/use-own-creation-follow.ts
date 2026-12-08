// 本页自己的 createWindow / splitPane 兑现后，把路由跳到新建的 window / pane。
// 新对象按发起时已知 id 的差集识别（见 resolvePendingCreationAction），tmux active 不参与：
// 其他客户端改 active 既不会被误认成新对象，也不会改写本页路由。
// 本页随后的显式选择（分屏点选、侧栏导航）会清掉未兑现的记账：最后一次用户操作说了算。

import type { TmuxWindow } from '@vibeterm/shared';
import type { PendingCreation } from '@vibeterm/stores';
import { useRuntime, useTmuxStore } from '@vibeterm/stores/react';
import { useEffect } from 'react';
import { resolvePendingCreationAction } from './selection-recovery';
import type { PaneSelectionDispatch } from './use-pane-selection-dispatch';

export const PENDING_CREATION_TTL_MS = 5000;

export interface OwnCreationFollowInput {
  deviceId: string;
  pending: PendingCreation;
  windows: readonly TmuxWindow[] | undefined;
  now: number;
  navigateToPane: PaneSelectionDispatch['navigateToPane'];
  clearPending: () => void;
  schedule: (callback: () => void, delayMs: number) => () => void;
}

/** effect 主体：兑现则导航并清账，过期则清账，否则在 TTL 到点时清账；返回 effect 的清理函数 */
export function applyOwnCreationFollow({
  deviceId,
  pending,
  windows,
  now,
  navigateToPane,
  clearPending,
  schedule,
}: OwnCreationFollowInput): (() => void) | undefined {
  const action = resolvePendingCreationAction({
    pending,
    now,
    ttlMs: PENDING_CREATION_TTL_MS,
    windows,
  });
  if (action.kind === 'defer') {
    return schedule(clearPending, action.delayMs);
  }
  if (action.kind === 'follow') {
    navigateToPane(deviceId, action.windowId, action.paneId);
  }
  clearPending();
  return undefined;
}

function scheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = window.setTimeout(callback, delayMs);
  return () => window.clearTimeout(timer);
}

export function useOwnCreationFollow({
  deviceId,
  windows,
  deviceConnected,
  dispatch,
}: {
  deviceId?: string;
  windows?: readonly TmuxWindow[];
  deviceConnected: boolean;
  dispatch: PaneSelectionDispatch;
}): void {
  const runtime = useRuntime();
  const pending = useTmuxStore((state) => (deviceId ? state.pendingCreation[deviceId] : undefined));
  const { navigateToPane } = dispatch;

  useEffect(() => {
    if (!deviceId || !deviceConnected || !pending) return;
    return applyOwnCreationFollow({
      deviceId,
      pending,
      windows,
      now: Date.now(),
      navigateToPane,
      clearPending: () => runtime.stores.tmux.getState().clearPendingCreation(deviceId),
      schedule: scheduleTimeout,
    });
  }, [deviceId, deviceConnected, pending, windows, navigateToPane, runtime]);
}
