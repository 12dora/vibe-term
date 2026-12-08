// pane 选择域的纯决策：所有输入显式传参，不碰 React / DOM / store。
// 副作用编排见 ./use-pane-*.ts，路由对账见 ./selection-recovery。

import {
  type TerminalSizeSnapshot,
  type TimedTerminalSizeSnapshot,
  shouldApplyRemotePaneSize,
} from '@vibeterm/terminal-ui';

export interface RuleWindowLike {
  id: string;
  layout?: string;
  panes: readonly { id: string; width: number; height: number }[];
}

export interface MissingSelectionState {
  isWindowMissing: boolean;
  isPaneMissing: boolean;
  /** 非空表示 URL 目标当前不在快照中，作为 settle 宽限计时的身份 */
  missingSelectionKey: string | null;
}

/** URL 目标的身份：settle 计时与「曾见过该 pane」记账共用同一个 key */
export function paneRouteKey({
  deviceId,
  windowId,
  resolvedPaneId,
}: {
  deviceId?: string;
  windowId?: string;
  resolvedPaneId?: string;
}): string {
  return `${deviceId}:${windowId}:${resolvedPaneId ?? ''}`;
}

export function resolveMissingSelection({
  deviceId,
  windowId,
  resolvedPaneId,
  hasWindowSnapshot,
  hasSelectedWindow,
  hasSelectedPane,
}: {
  deviceId?: string;
  windowId?: string;
  resolvedPaneId?: string;
  hasWindowSnapshot: boolean;
  hasSelectedWindow: boolean;
  hasSelectedPane: boolean;
}): MissingSelectionState {
  const isWindowMissing = hasWindowSnapshot && Boolean(windowId) && !hasSelectedWindow;
  const isPaneMissing =
    hasWindowSnapshot &&
    Boolean(windowId) &&
    Boolean(resolvedPaneId) &&
    hasSelectedWindow &&
    !hasSelectedPane;
  return {
    isWindowMissing,
    isPaneMissing,
    missingSelectionKey:
      isWindowMissing || isPaneMissing
        ? paneRouteKey({ deviceId, windowId, resolvedPaneId })
        : null,
  };
}

/**
 * URL 点名的 pane 是否已被快照确认关闭：它曾出现在快照里、随后连同所在 window 或单独从快照消失。
 * 「还没出现在快照里」（深链、刚 split / 新建出来的目标）不算，仍走 settle 宽限期。
 */
export function resolveConfirmedPaneClosure({
  routeKey,
  seenRouteKey,
  isWindowMissing,
  isPaneMissing,
  hasSelectedPane,
}: {
  routeKey: string;
  seenRouteKey: string | null;
  isWindowMissing: boolean;
  isPaneMissing: boolean;
  hasSelectedPane: boolean;
}): boolean {
  if (hasSelectedPane || !(isWindowMissing || isPaneMissing)) return false;
  return seenRouteKey === routeKey;
}

/** PC 分屏：非移动端 + 当前 window 多 pane + layout 可用 + 选择未失效 */
export function resolveSplitView({
  isMobile,
  selectedWindow,
  isSelectionInvalid,
}: {
  isMobile: boolean;
  selectedWindow?: RuleWindowLike;
  isSelectionInvalid: boolean;
}): boolean {
  return Boolean(
    !isMobile &&
      selectedWindow &&
      selectedWindow.panes.length > 1 &&
      selectedWindow.layout &&
      !isSelectionInvalid
  );
}

/** 移动端多 pane window 走拼接布局，返回需要拼接的 windowId */
export function resolveStackedLayoutTarget({
  isMobile,
  selectedWindow,
}: {
  isMobile: boolean;
  selectedWindow?: RuleWindowLike;
}): string | null {
  return isMobile && selectedWindow && selectedWindow.panes.length > 1 ? selectedWindow.id : null;
}

export type SelectDispatchAction =
  | { kind: 'skip' }
  | { kind: 'focus'; dispatchKey: string }
  | { kind: 'select'; dispatchKey: string; fullSelectWindowKey: string };

/**
 * 路由就绪后是否下发 select：同一路由身份只派发一次；分屏内同 window 且该 window
 * 已做过完整 select 时改走轻量 FOCUS_PANE，避免已渲染 pane 被 reset 重放。
 */
export function resolveSelectDispatch({
  deviceId,
  windowId,
  paneId,
  lastDispatchedKey,
  isSplitView,
  lastFullSelectWindowKey,
  selectedWindowPaneIds,
}: {
  deviceId: string;
  windowId: string;
  paneId: string;
  lastDispatchedKey: string | null;
  isSplitView: boolean;
  lastFullSelectWindowKey: string | null;
  selectedWindowPaneIds: readonly string[] | undefined;
}): SelectDispatchAction {
  const dispatchKey = `${deviceId}:${windowId}:${paneId}`;
  if (lastDispatchedKey === dispatchKey) {
    return { kind: 'skip' };
  }

  const fullSelectWindowKey = `${deviceId}:${windowId}`;
  const canUseLightFocus =
    isSplitView &&
    lastFullSelectWindowKey === fullSelectWindowKey &&
    Boolean(selectedWindowPaneIds?.some((id) => id === paneId));

  return canUseLightFocus
    ? { kind: 'focus', dispatchKey }
    : { kind: 'select', dispatchKey, fullSelectWindowKey };
}

/** 分屏下焦点 Terminal 的容器只是它自己的 pane 区域，select 尺寸按整个终端区域换算 */
export function resolveSplitSelectSize(
  rect: { width: number; height: number } | null | undefined,
  cell: { width: number; height: number } | null | undefined
): TerminalSizeSnapshot | undefined {
  // cell 尺寸在字体就绪前可能为 0，除下去会得到 Infinity 并被当作 select 尺寸发上线，
  // 量不到就不带尺寸，交给 Terminal 的 sync 路径异步补
  if (
    !rect ||
    !cell ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    cell.width <= 0 ||
    cell.height <= 0
  ) {
    return undefined;
  }
  return {
    cols: Math.max(2, Math.floor(rect.width / cell.width)),
    rows: Math.max(2, Math.floor(rect.height / cell.height)),
  };
}

/** 本地量不到尺寸时回落到快照里目标 pane 的尺寸 */
export function resolveSnapshotSelectSize({
  windows,
  windowId,
  paneId,
}: {
  windows: readonly RuleWindowLike[] | undefined;
  windowId?: string;
  paneId?: string;
}): TerminalSizeSnapshot | undefined {
  if (!windowId || !paneId || !windows) {
    return undefined;
  }
  const targetWindow = windows.find((window) => window.id === windowId);
  const targetPane = targetWindow?.panes.find((pane) => pane.id === paneId);
  if (!targetPane || targetPane.width <= 1 || targetPane.height <= 1) {
    return undefined;
  }
  return { cols: targetPane.width, rows: targetPane.height };
}

export type RemotePaneSizeAction =
  | { kind: 'skip' }
  | { kind: 'retry'; delayMs: number }
  | { kind: 'apply'; cols: number; rows: number; clearPendingLocalSize: boolean; resize: boolean };

/**
 * 远端 pane 尺寸回灌判定：分屏由 layout 驱动不回灌；本地刚发出的 resize 未被确认前
 * 让位并安排重试；尺寸一致时只清 pending 不重排。
 */
export function resolveRemotePaneSizeSync({
  now,
  isSplitView,
  canInteractWithPane,
  isLoading,
  remotePane,
  currentSize,
  pendingLocalSize,
  ttlMs,
}: {
  now: number;
  isSplitView: boolean;
  canInteractWithPane: boolean;
  isLoading: boolean;
  remotePane: { width: number; height: number } | null | undefined;
  currentSize: TerminalSizeSnapshot | null;
  pendingLocalSize: TimedTerminalSizeSnapshot | null;
  ttlMs: number;
}): RemotePaneSizeAction {
  if (isSplitView) return { kind: 'skip' };
  if (!canInteractWithPane || !remotePane || isLoading) return { kind: 'skip' };
  if (!currentSize) return { kind: 'skip' };

  const cols = Math.max(2, Math.floor(remotePane.width || 0));
  const rows = Math.max(2, Math.floor(remotePane.height || 0));

  if (!shouldApplyRemotePaneSize({ now, remoteSize: { cols, rows }, pendingLocalSize, ttlMs })) {
    const elapsed = Math.max(0, now - (pendingLocalSize?.at ?? now));
    return { kind: 'retry', delayMs: Math.max(1, ttlMs - elapsed + 1) };
  }

  return {
    kind: 'apply',
    cols,
    rows,
    clearPendingLocalSize: Boolean(pendingLocalSize),
    resize: currentSize.cols !== cols || currentSize.rows !== rows,
  };
}
