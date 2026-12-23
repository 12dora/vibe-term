// 单个节点的系统概览（`GET /api/system/overview`）：负载、运行时长与各设备的窗口。
// 每个节点有自己的 QueryClient，key 不必带节点 id。

import { useQuery } from '@tanstack/react-query';
import { type ApiClient, toApiError } from '@vibeterm/api-client';
import type { SystemOverview } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';

export const systemOverviewQueryKey = ['system', 'overview'] as const;

const REFRESH_MS = 30_000;

/** 旧节点没有这个端点（404）时为 null：属于正常结论，不算失败。 */
export async function fetchSystemOverview(client: ApiClient): Promise<SystemOverview | null> {
  const res = await client.fetch('/api/system/overview');
  if (res.status === 404) return null;
  if (!res.ok) throw await toApiError(res, 'Failed to load system overview');
  return (await res.json()) as SystemOverview;
}

export interface SystemOverviewState {
  overview: SystemOverview | null;
  /** 第一份回答还没到 */
  loading: boolean;
}

/** react-query 在页面隐藏时自动停掉 `refetchInterval`，这里不必再判可见性。 */
export function useSystemOverview(): SystemOverviewState {
  const runtime = useRuntime();
  const { data, isPending } = useQuery({
    queryKey: systemOverviewQueryKey,
    queryFn: () => fetchSystemOverview(runtime.apiClient),
    refetchInterval: (query) => (query.state.data === null ? false : REFRESH_MS),
    refetchOnWindowFocus: (query) => query.state.data !== null,
    staleTime: REFRESH_MS / 2,
    retry: false,
    throwOnError: false,
  });
  return { overview: data ?? null, loading: isPending };
}
