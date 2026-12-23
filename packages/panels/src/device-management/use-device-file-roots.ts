// 整个节点只订阅一次文件根，归并成「设备 id → 目录」下发。
// 与文件侧栏同一个 query key：`file-roots` 设置事件失效 ['files'] 后，
// 在弹窗里配完目录，文件入口立刻从禁用变可用。

import { useQuery } from '@tanstack/react-query';
import { fetchFileRoots } from '@vibeterm/api-client';
import type { FileRootDto } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { useMemo } from 'react';
import { usePruneStaleFilesVisibility } from '../files/use-prune-files-visibility';

/** 每台设备取一个目录：启用的优先，其次按列表顺序。 */
export function rootsByDevice(roots: readonly FileRootDto[]): ReadonlyMap<string, FileRootDto> {
  const byDevice = new Map<string, FileRootDto>();
  for (const root of roots) {
    const current = byDevice.get(root.deviceId);
    if (!current || (!current.enabled && root.enabled)) byDevice.set(root.deviceId, root);
  }
  return byDevice;
}

export function useDeviceFileRoots(
  runtimeNodeId: string,
  offline: boolean
): ReadonlyMap<string, FileRootDto> {
  const runtime = useRuntime();
  const rootsQuery = useQuery({
    queryKey: ['files', 'roots'],
    queryFn: () => fetchFileRoots(runtime.apiClient),
    enabled: runtime.features.filesUi && !offline,
    throwOnError: false,
  });
  // 设备页是文件开关的权威清理点：侧栏里没打开过的远端分节不挂运行时，拿不到目录列表
  usePruneStaleFilesVisibility(runtimeNodeId, rootsQuery, !offline);
  const roots = rootsQuery.data?.roots;
  return useMemo(() => rootsByDevice(roots ?? []), [roots]);
}
