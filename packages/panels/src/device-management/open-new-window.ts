// 概览卡片上的「新建窗口」：没连上先连，等到窗口列表后新建，再给出新窗口的位置。

import type { TmuxWindow } from '@vibeterm/shared';
import type { AppRuntime } from '@vibeterm/stores';
import { pickActivePane } from '../device-tree/device-tree-navigation';

const STEP_TIMEOUT_MS = 12_000;

type TmuxStore = AppRuntime['stores']['tmux'];
type TmuxState = ReturnType<TmuxStore['getState']>;

export type NewWindowResult =
  | { status: 'opened'; windowId: string; paneId: string }
  | { status: 'connectFailed' | 'windowFailed' | 'aborted' };

/** 等 store 满足条件；超时或中止返回 null。 */
function waitForTmux<T>(
  store: TmuxStore,
  pick: (state: TmuxState) => T | null,
  signal: AbortSignal,
  timeoutMs: number
): Promise<T | null> {
  return new Promise((resolve) => {
    let unsubscribe: () => void = () => undefined;
    const finish = (value: T | null) => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    signal.addEventListener('abort', onAbort);
    const check = (state: TmuxState) => {
      const value = pick(state);
      if (value !== null) finish(value);
    };
    unsubscribe = store.subscribe(check);
    if (signal.aborted) finish(null);
    else check(store.getState());
  });
}

export async function openNewWindow({
  store,
  deviceId,
  connect,
  signal,
  timeoutMs = STEP_TIMEOUT_MS,
}: {
  store: TmuxStore;
  deviceId: string;
  connect: () => void;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<NewWindowResult> {
  const initial = store.getState();
  const connected = initial.deviceConnected[deviceId] === true;
  // 断开后 store 里留着旧快照：重连时要等到新的一份，否则会把期间别处开的窗口认成刚建的
  const staleSnapshot = connected ? undefined : initial.snapshots[deviceId];
  if (!connected) connect();

  const windows = await waitForTmux<readonly TmuxWindow[] | 'failed'>(
    store,
    (state) => {
      if (state.deviceErrors[deviceId]) return 'failed';
      const snapshot = state.snapshots[deviceId];
      if (state.deviceConnected[deviceId] !== true || snapshot === staleSnapshot) return null;
      return snapshot?.session?.windows ?? null;
    },
    signal,
    timeoutMs
  );
  if (signal.aborted) return { status: 'aborted' };
  if (windows === null || windows === 'failed') return { status: 'connectFailed' };

  const known = new Set(windows.map((window) => window.id));
  store.getState().createWindow(deviceId);
  const opened = await waitForTmux(
    store,
    (state) => {
      for (const window of state.snapshots[deviceId]?.session?.windows ?? []) {
        const pane = known.has(window.id) ? undefined : pickActivePane(window.panes);
        if (pane) return { windowId: window.id, paneId: pane.id };
      }
      return null;
    },
    signal,
    timeoutMs
  );
  store.getState().clearPendingCreation(deviceId);
  if (signal.aborted) return { status: 'aborted' };
  return opened ? { status: 'opened', ...opened } : { status: 'windowFailed' };
}
