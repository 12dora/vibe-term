// 路由改写与用户动作的共享出口：route 对账、建窗跟随、分屏点选、关闭回落都经由这里改写 URL，
// select 尺寸计算也只有一份实现。本 hook 不含 effect，放在 hook 调用序列的任意位置都不影响
// 副作用执行顺序。

import type { TmuxWindow } from '@vibeterm/shared';
import { type HostServices, encodePaneIdForUrl, hostAppPath } from '@vibeterm/stores';
import { useRuntime, useTmuxStore } from '@vibeterm/stores/react';
import type { TerminalRef } from '@vibeterm/terminal-ui';
import { type RefObject, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router';
import { resolveCloseFallback } from './close-pane-fallback';
import type { PaneSelectionRefs } from './use-pane-selection-state';
import { type GetSelectSize, useSelectSize } from './use-select-size';

export interface PaneSelectionDispatch {
  navigateToPane: (deviceId: string, windowId: string, paneId: string) => void;
  navigateToDeviceList: () => void;
  getSelectSize: GetSelectSize;
  handleUserSelectPane: (windowId: string, paneId: string) => void;
  /** 关闭 pane：若关的是 URL 点名的 pane，先把路由挪到幸存目标再发 close-pane */
  handleClosePane: (windowId: string, paneId: string) => void;
}

function paneRoutePath(
  host: HostServices,
  deviceId: string,
  windowId: string,
  paneId: string
): string {
  return hostAppPath(
    host,
    `/devices/${deviceId}/windows/${windowId}/panes/${encodePaneIdForUrl(paneId)}`
  );
}

export function usePaneSelectionDispatch({
  deviceId,
  windowId,
  resolvedPaneId,
  windows,
  terminalRef,
  terminalContainerRef,
  refs,
}: {
  deviceId?: string;
  windowId?: string;
  resolvedPaneId?: string;
  windows?: readonly TmuxWindow[];
  terminalRef: RefObject<TerminalRef | null>;
  terminalContainerRef: RefObject<HTMLDivElement | null>;
  refs: PaneSelectionRefs;
}): PaneSelectionDispatch {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const closePane = useTmuxStore((state) => state.closePane);
  const clearPendingCreation = useTmuxStore((state) => state.clearPendingCreation);

  // URL 点名的 pane：每次渲染同步成入参，并在导航时立刻更新。
  // 同一次点击里可能已经先发生过一次 navigate（焦点跟随），此时入参还停在上一帧的值，
  // 关闭回落若照着旧值判断就会得出「关的不是路由 pane」，URL 最后落在已删除的 pane 上。
  const routePaneRef = useRef<{ windowId?: string; paneId?: string }>({
    windowId,
    paneId: resolvedPaneId,
  });
  routePaneRef.current = { windowId, paneId: resolvedPaneId };

  const navigateToPane = useCallback(
    (targetDeviceId: string, targetWindowId: string, targetPaneId: string) => {
      routePaneRef.current = { windowId: targetWindowId, paneId: targetPaneId };
      navigate(paneRoutePath(runtime.host, targetDeviceId, targetWindowId, targetPaneId), {
        replace: true,
      });
    },
    [navigate, runtime.host]
  );

  const navigateToDeviceList = useCallback(() => {
    navigate(hostAppPath(runtime.host, '/devices'), { replace: true });
  }, [navigate, runtime.host]);

  const getSelectSize = useSelectSize({ windows, terminalRef, terminalContainerRef, refs });

  // 分屏：点击非焦点 pane 切焦点（URL 为真相源，select effect 走轻量 FOCUS_PANE）
  const handleUserSelectPane = useCallback(
    (targetWindowId: string, targetPaneId: string) => {
      if (!deviceId) return;
      clearPendingCreation(deviceId);
      navigateToPane(deviceId, targetWindowId, targetPaneId);
    },
    [clearPendingCreation, deviceId, navigateToPane]
  );

  // 关闭 pane：路由指向它时先落到幸存目标（本窗剩余 pane → 其他窗口 → 设备列表），
  // 再发 close-pane，避免 URL 短暂指向已删除的 pane
  const handleClosePane = useCallback(
    (targetWindowId: string, targetPaneId: string) => {
      if (!deviceId) return;
      const route = routePaneRef.current;
      const fallback = resolveCloseFallback({
        windows,
        routeWindowId: route.windowId,
        routePaneId: route.paneId,
        closingWindowId: targetWindowId,
        closingPaneId: targetPaneId,
      });
      if (fallback.kind === 'pane') {
        navigateToPane(deviceId, fallback.windowId, fallback.paneId);
      } else if (fallback.kind === 'device-list') {
        navigateToDeviceList();
      }
      closePane(deviceId, targetPaneId);
    },
    [closePane, deviceId, navigateToDeviceList, navigateToPane, windows]
  );

  return {
    navigateToPane,
    navigateToDeviceList,
    getSelectSize,
    handleUserSelectPane,
    handleClosePane,
  };
}
