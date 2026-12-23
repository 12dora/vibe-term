// 一个节点的设备列表：拉取（离线时退回缓存 / 宿主快照）、错误水合、排序与重试。

import { useQuery } from '@tanstack/react-query';
import { authoritativeDeviceList, fetchDevices } from '@vibeterm/api-client';
import type { Device } from '@vibeterm/shared';
import { retryNodeQuery } from '@vibeterm/stores';
import { useRuntime, useSiteStore, useTmuxStore } from '@vibeterm/stores/react';
import { useCallback, useEffect, useMemo } from 'react';
import { sortDevices } from '../device-tree/device-tree-selectors';

const NO_DEVICES: Device[] = [];

export interface DeviceListOptions {
  devicesQueryKey: readonly unknown[];
  offline: boolean;
  fallbackDevices?: readonly Device[];
  onDevicesLoaded?: (devices: Device[]) => void;
}

export function useDeviceList({
  devicesQueryKey,
  offline,
  fallbackDevices,
  onDevicesLoaded,
}: DeviceListOptions) {
  const runtime = useRuntime();
  const language = useSiteStore((state) => state.settings?.language ?? 'en_US');
  const hydrateDeviceErrors = useTmuxStore((state) => state.hydrateDeviceErrors);

  const { data, isError, error, isSuccess, isPlaceholderData, refetch } = useQuery({
    queryKey: devicesQueryKey,
    queryFn: () => fetchDevices(runtime.apiClient),
    throwOnError: false,
    enabled: !offline,
  });

  // 冷启动首帧拿到的可能是本地快照（占位）：它照常渲染，但错误水合与回写快照都要等真列表。
  const authoritative = authoritativeDeviceList({ data, isSuccess, isPlaceholderData });

  useEffect(() => {
    if (!authoritative?.devices) return;
    hydrateDeviceErrors(
      authoritative.devices.map((d) => ({
        deviceId: d.id,
        lastError: d.lastError ?? null,
        lastErrorType: d.lastErrorType ?? null,
      }))
    );
    onDevicesLoaded?.(authoritative.devices);
  }, [authoritative, hydrateDeviceErrors, onDevicesLoaded]);

  const loaded = useMemo(() => {
    const list = data?.devices ?? (offline ? fallbackDevices : undefined);
    return list ? sortDevices(list, language) : undefined;
  }, [data?.devices, offline, fallbackDevices, language]);

  // 错误对象要留给面板：`NODE_LOGIN_REQUIRED` / `NODE_UNREACHABLE` 各有各的提示，
  // 一律显示成「加载设备列表失败」等于把真正的原因藏起来。
  // 宿主可能给这台 node 记了「打不通」的请求退避，重试按下要先掀开它再回源
  // （见 `retryNodeQuery`：顺序反了这一发就会在网络之前被驳回）。
  const retry = useCallback(() => retryNodeQuery(runtime, refetch), [runtime, refetch]);

  // 拿到列表（离线时的空列表也算）为 ready，否则是加载中 / 加载失败
  const status: 'loading' | 'error' | 'ready' =
    loaded || offline ? 'ready' : isError ? 'error' : 'loading';

  return {
    status,
    error: isError ? error : null,
    retry,
    loaded,
    devices: loaded ?? NO_DEVICES,
    isPlaceholderData,
  };
}
