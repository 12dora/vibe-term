// 单个节点的系统概览（`GET /api/system/overview`）：负载、运行时长与各设备的窗口。
// 每个节点有自己的 QueryClient，key 不必带节点 id。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ApiClient,
  ApiError,
  devicesQueryKey as defaultDevicesQueryKey,
  toApiError,
} from '@vibeterm/api-client';
import type { SystemOverview } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { useEffect } from 'react';

export const systemOverviewQueryKey = ['system', 'overview'] as const;

const REFRESH_MS = 30_000;

/** 旧节点没有这个端点（404）时为 null：属于正常结论，不算失败。 */
export async function fetchSystemOverview(
  client: ApiClient,
  signal?: AbortSignal
): Promise<SystemOverview | null> {
  const res = await client.fetch('/api/system/overview', { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw await toApiError(res, 'Failed to load system overview');
  return (await res.json()) as SystemOverview;
}

export interface SystemOverviewState {
  overview: SystemOverview | null;
  /** 第一份回答还没到 */
  loading: boolean;
}

/** 旧节点没有这个端点：停掉自动刷新，重新进入页面时再问一次（可能已经升级）。 */
function supported(query: { state: { data?: SystemOverview | null } }): boolean {
  return query.state.data !== null;
}

/**
 * `offline`：节点暂时连不上，停止请求，保留上一份回答。
 * react-query 在页面隐藏时自动停掉 `refetchInterval`，这里不必再判可见性。
 */
export function useSystemOverview(offline: boolean): SystemOverviewState {
  const runtime = useRuntime();
  const queryClient = useQueryClient();
  const { data, error, isPending } = useQuery({
    queryKey: systemOverviewQueryKey,
    queryFn: ({ signal }) => fetchSystemOverview(runtime.apiClient, signal),
    enabled: !offline,
    refetchInterval: (query) => (query.state.data === null ? false : REFRESH_MS),
    refetchOnWindowFocus: supported,
    refetchOnReconnect: supported,
    staleTime: REFRESH_MS / 2,
    retry: false,
    throwOnError: false,
  });
  // 会话失效由设备列表那条路统一恢复（静默重登或改成「登录该节点」），这里只负责触发它
  useEffect(() => {
    if (error instanceof ApiError && error.status === 401) {
      void queryClient.invalidateQueries({ queryKey: defaultDevicesQueryKey });
    }
  }, [error, queryClient]);
  return { overview: data ?? null, loading: isPending && !offline };
}
