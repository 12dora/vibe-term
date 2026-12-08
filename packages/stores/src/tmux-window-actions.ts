// 窗口/pane 域动作：窗口与 pane 的结构增删改、终端输入下发、pane 数据订阅门面。
// 除 createWindow / splitPane 记账 pendingCreation（本页自己的新建，供路由跳到新对象）外，其余均为纯下发。

import type { PaneSubscriptionManager } from './pane-subscriptions';
import type { RuntimeCore } from './runtime';
import type { PendingCreation, TmuxSetState, TmuxState } from './tmux-state';

export type TmuxWindowActions = Pick<
  TmuxState,
  | 'sendInput'
  | 'paste'
  | 'createWindow'
  | 'clearPendingCreation'
  | 'closeWindow'
  | 'closePane'
  | 'renameWindow'
  | 'subscribePanes'
  | 'mountPane'
  | 'requestPaneScreen'
  | 'fetchPaneHistory'
  | 'splitPane'
  | 'renamePane'
  | 'movePane'
  | 'breakPane'
>;

export interface TmuxWindowActionsDeps {
  setState: TmuxSetState;
  paneSubscriptions: Pick<
    PaneSubscriptionManager,
    'setManualSubscriptions' | 'mountPane' | 'requestPaneScreen' | 'fetchPaneHistory'
  >;
}

function deviceWindows(state: TmuxState, deviceId: string) {
  return state.snapshots[deviceId]?.session?.windows;
}

function withPendingCreation(
  state: TmuxState,
  deviceId: string,
  pending: PendingCreation
): Pick<TmuxState, 'pendingCreation'> {
  return { pendingCreation: { ...state.pendingCreation, [deviceId]: pending } };
}

/** 没有快照（或被分屏的 pane 不在快照里）时无从比对新对象，不记账 */
function recordWindowCreation(state: TmuxState, deviceId: string): Partial<TmuxState> {
  const windows = deviceWindows(state, deviceId);
  if (!windows) return state;
  return withPendingCreation(state, deviceId, {
    kind: 'window',
    at: Date.now(),
    knownWindowIds: windows.map((window) => window.id),
  });
}

function recordPaneCreation(
  state: TmuxState,
  deviceId: string,
  paneId: string
): Partial<TmuxState> {
  const window = deviceWindows(state, deviceId)?.find((candidate) =>
    candidate.panes.some((pane) => pane.id === paneId)
  );
  if (!window) return state;
  return withPendingCreation(state, deviceId, {
    kind: 'pane',
    at: Date.now(),
    windowId: window.id,
    knownPaneIds: window.panes.map((pane) => pane.id),
  });
}

export function createTmuxWindowActions(
  core: RuntimeCore,
  deps: TmuxWindowActionsDeps
): TmuxWindowActions {
  return {
    sendInput(deviceId, paneId, data, isComposing = false) {
      if (!deviceId || !paneId) return;
      core.transport.send({ type: 'terminal-input', deviceId, paneId, data, isComposing });
    },

    paste(deviceId, paneId, data) {
      if (!deviceId || !paneId) return;
      core.transport.send({ type: 'terminal-paste', deviceId, paneId, data });
    },

    createWindow(deviceId, name, cwd) {
      if (!deviceId) return;
      core.transport.send({ type: 'create-window', deviceId, name, cwd });
      deps.setState((prev) => recordWindowCreation(prev, deviceId));
    },

    clearPendingCreation(deviceId) {
      if (!deviceId) return;
      deps.setState((prev) => {
        if (prev.pendingCreation[deviceId] === undefined) return prev;
        const next = { ...prev.pendingCreation };
        delete next[deviceId];
        return { pendingCreation: next };
      });
    },

    closeWindow(deviceId, windowId) {
      if (!deviceId || !windowId) return;
      core.transport.send({ type: 'close-window', deviceId, windowId });
    },

    closePane(deviceId, paneId) {
      if (!deviceId || !paneId) return;
      core.transport.send({ type: 'close-pane', deviceId, paneId });
    },

    renameWindow(deviceId, windowId, name) {
      if (!deviceId || !windowId) return;
      core.transport.send({ type: 'rename-window', deviceId, windowId, name });
    },

    subscribePanes(deviceId, paneIds) {
      if (!deviceId) return;
      deps.paneSubscriptions.setManualSubscriptions(deviceId, paneIds);
    },

    mountPane(deviceId, paneId) {
      if (!deviceId || !paneId) return () => {};
      return deps.paneSubscriptions.mountPane(deviceId, paneId);
    },

    requestPaneScreen(deviceId, paneId) {
      if (!deviceId || !paneId) return;
      deps.paneSubscriptions.requestPaneScreen(deviceId, paneId);
    },

    fetchPaneHistory(deviceId, paneId, cursor = null) {
      if (!deviceId || !paneId) return;
      deps.paneSubscriptions.fetchPaneHistory(deviceId, paneId, cursor);
    },

    splitPane(deviceId, paneId, direction, cwd) {
      if (!deviceId || !paneId) return;
      core.transport.send({ type: 'split-pane', deviceId, paneId, direction, cwd });
      deps.setState((prev) => recordPaneCreation(prev, deviceId, paneId));
    },

    renamePane(deviceId, paneId, name) {
      if (!deviceId || !paneId) return;
      core.transport.send({ type: 'rename-pane', deviceId, paneId, name });
    },

    movePane(deviceId, srcPaneId, dstPaneId, position) {
      if (!deviceId || !srcPaneId || !dstPaneId || srcPaneId === dstPaneId) return;
      core.transport.send({ type: 'move-pane', deviceId, srcPaneId, dstPaneId, position });
    },

    breakPane(deviceId, paneId) {
      if (!deviceId || !paneId) return;
      core.transport.send({ type: 'break-pane', deviceId, paneId });
    },
  };
}
