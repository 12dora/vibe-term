// 从概览卡片进入终端：打开设备、打开某个窗口、新建窗口。
// 与侧边栏同一套语义：没连上先经宿主的连接适配器连接，用户的连接意图随之记下。

import { hostAppPath } from '@vibeterm/stores';
import { useRuntime } from '@vibeterm/stores/react';
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import type { DeviceConnectionAdapter } from '../device-connection';
import { buildPaneRoutePath } from '../device-tree/device-tree-navigation';
import { deviceConnectAction } from './device-card-connect-toggle';
import type { DeviceWindowRow } from './device-overview-model';
import { openNewWindow } from './open-new-window';

export interface DeviceLinkProps {
  to: string;
  onClick: (event: MouseEvent) => void;
}

export interface DeviceLaunch {
  /** 设备页自己会落到上次或当前的窗口 */
  deviceLink: DeviceLinkProps;
  windowLink: (row: DeviceWindowRow) => DeviceLinkProps;
  createWindow: () => void;
  creating: boolean;
}

/** 新标签页打开时，连接由那个标签页自己负责 */
function opensElsewhere(event: MouseEvent): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

export function useDeviceLaunch(
  deviceId: string,
  connection: DeviceConnectionAdapter
): DeviceLaunch {
  const { t } = useTranslation();
  const runtime = useRuntime();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  const ensureConnected = useCallback(() => {
    if (deviceConnectAction(connection.status(deviceId)) === 'connect') {
      connection.connect(deviceId);
    }
  }, [connection, deviceId]);

  const createWindow = useCallback(async () => {
    const abort = new AbortController();
    abortRef.current?.abort();
    abortRef.current = abort;
    setCreating(true);
    const result = await openNewWindow({
      store: runtime.stores.tmux,
      deviceId,
      connect: ensureConnected,
      signal: abort.signal,
    });
    if (result.status === 'aborted') return;
    setCreating(false);
    if (result.status === 'opened') {
      navigate(buildPaneRoutePath(runtime.host, deviceId, result.windowId, result.paneId));
    } else {
      toast.error(t(`files.agentLaunch.${result.status}`));
    }
  }, [runtime, deviceId, ensureConnected, navigate, t]);

  return useMemo(() => {
    const tmux = runtime.stores.tmux;
    const devicePath = hostAppPath(runtime.host, `/devices/${deviceId}`);
    const enter = (event: MouseEvent, windowId?: string) => {
      if (opensElsewhere(event)) return;
      tmux.getState().clearPendingCreation(deviceId);
      if (windowId && connection.isConnected(deviceId)) {
        tmux.getState().selectWindow(deviceId, windowId);
      }
      ensureConnected();
    };
    return {
      deviceLink: { to: devicePath, onClick: (event) => enter(event) },
      windowLink: (row) => ({
        to: row.paneId
          ? buildPaneRoutePath(runtime.host, deviceId, row.id, row.paneId)
          : devicePath,
        onClick: (event) => enter(event, row.id),
      }),
      createWindow: () => void createWindow(),
      creating,
    };
  }, [runtime, deviceId, connection, ensureConnected, createWindow, creating]);
}
