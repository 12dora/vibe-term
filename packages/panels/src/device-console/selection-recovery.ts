import type { PendingCreation } from '@vibeterm/stores';

export interface PaneSelection {
  windowId: string;
  paneId: string;
}

export interface SelectionPaneLike {
  id: string;
  active?: boolean;
}

export interface SelectionWindowLike {
  id: string;
  active?: boolean;
  panes: readonly SelectionPaneLike[];
}

export function resolveDeviceDefaultSelection({
  windows,
  routeWindowId,
}: {
  windows: readonly SelectionWindowLike[];
  routeWindowId?: string;
}): { windowId: string; paneId: string } | null {
  if (routeWindowId) return null;
  const activeWindow = windows.find((window) => window.active && window.panes.length > 0);
  const targetWindow = activeWindow ?? windows.find((window) => window.panes.length > 0);
  if (!targetWindow) return null;
  const targetPane = pickActiveSelectionPane(targetWindow);
  return targetPane ? { windowId: targetWindow.id, paneId: targetPane.id } : null;
}

export function pickActiveSelectionPane(
  window: SelectionWindowLike
): SelectionPaneLike | undefined {
  return window.panes.find((pane) => pane.active) ?? window.panes[0];
}

export type RouteSelectionAction =
  | { kind: 'stay' }
  | { kind: 'leave-device' }
  | { kind: 'navigate'; windowId: string; paneId: string };

/**
 * 路由点名的 window/pane 与快照对账：决定停留、回落到设备列表，还是改写路由。
 * tmux active 只是数据，从不作为改写路由的理由；只有目标被确认销毁（settledMissing）
 * 或同一 pane 被 move/break 到别的窗口时才离开 URL。
 */
export function resolveRouteTarget({
  windows,
  routeWindowId,
  routePaneId,
  settledMissing,
}: {
  windows: readonly SelectionWindowLike[];
  routeWindowId: string;
  routePaneId?: string;
  settledMissing: boolean;
}): RouteSelectionAction {
  const targetWindow = windows.find((window) => window.id === routeWindowId);
  if (targetWindow && !routePaneId) {
    return navigateToWindowPane(targetWindow);
  }
  if (targetWindow?.panes.some((pane) => pane.id === routePaneId)) {
    return { kind: 'stay' };
  }

  // pane 被 move/break/join 到了其他窗口（原窗口可能已随之消失）：跟随 pane id
  const relocatedWindow = routePaneId
    ? windows.find((window) => window.panes.some((pane) => pane.id === routePaneId))
    : undefined;
  if (relocatedWindow && routePaneId) {
    return { kind: 'navigate', windowId: relocatedWindow.id, paneId: routePaneId };
  }

  // 快照里没有 ≠ 已关闭：未确认销毁前一律停在 URL 上
  if (!settledMissing) {
    return { kind: 'stay' };
  }
  if (windows.length === 0) {
    return { kind: 'leave-device' };
  }
  if (targetWindow) {
    return navigateToWindowPane(targetWindow);
  }
  const fallback = resolveDeviceDefaultSelection({ windows });
  return fallback ? { kind: 'navigate', ...fallback } : { kind: 'stay' };
}

function navigateToWindowPane(window: SelectionWindowLike): RouteSelectionAction {
  const pane = pickActiveSelectionPane(window);
  return pane ? { kind: 'navigate', windowId: window.id, paneId: pane.id } : { kind: 'stay' };
}

export type PendingCreationAction =
  | { kind: 'clear' }
  | { kind: 'defer'; delayMs: number }
  | { kind: 'follow'; windowId: string; paneId: string };

/**
 * 本页自己的新建（createWindow / splitPane）兑现判定：快照里出现发起时不认识的 window / pane id，
 * 就是本页新建的对象，路由跳过去；TTL 内没出现则继续等，过期丢弃。从不参考 tmux active。
 */
export function resolvePendingCreationAction({
  pending,
  now,
  ttlMs,
  windows,
}: {
  pending: PendingCreation;
  now: number;
  ttlMs: number;
  windows: readonly SelectionWindowLike[] | undefined;
}): PendingCreationAction {
  const elapsed = now - pending.at;
  if (elapsed > ttlMs) {
    return { kind: 'clear' };
  }
  const target = windows ? findCreatedTarget(pending, windows) : null;
  return target ? { kind: 'follow', ...target } : { kind: 'defer', delayMs: ttlMs - elapsed };
}

function findCreatedTarget(
  pending: PendingCreation,
  windows: readonly SelectionWindowLike[]
): PaneSelection | null {
  if (pending.kind === 'window') {
    const created = windows.find(
      (window) => !pending.knownWindowIds.includes(window.id) && window.panes.length > 0
    );
    const pane = created ? pickActiveSelectionPane(created) : undefined;
    return created && pane ? { windowId: created.id, paneId: pane.id } : null;
  }
  const window = windows.find((candidate) => candidate.id === pending.windowId);
  const pane = window?.panes.find((candidate) => !pending.knownPaneIds.includes(candidate.id));
  return window && pane ? { windowId: window.id, paneId: pane.id } : null;
}
