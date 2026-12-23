import { useMutation, useQueryClient } from '@tanstack/react-query';
import { parseApiError } from '@vibeterm/api-client';
import { useRuntime } from '@vibeterm/stores/react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

export interface SettingsRowMutationOptions {
  /** 单条记录的 REST 地址：PATCH 启停，DELETE 删除。 */
  endpoint: string;
  /** 启停与删除成功后失效的列表 query。 */
  queryKey: string;
  /** 删除还会波及的其他 query。 */
  deleteAlsoInvalidates?: string[];
  updateFailed: string;
  deleteFailed: string;
  deleted: string;
}

/** 设置页列表行（机器人 / 账号 / 模型服务商）共用的启停与删除请求。 */
export function useSettingsRowMutations({
  endpoint,
  queryKey,
  deleteAlsoInvalidates = [],
  updateFailed,
  deleteFailed,
  deleted,
}: SettingsRowMutationOptions) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { apiClient } = useRuntime();

  const toggleEnabledMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const res = await apiClient.fetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        throw new Error(await parseApiError(res, updateFailed));
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: [queryKey] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('common.error'));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async () => {
      const res = await apiClient.fetch(endpoint, {
        method: 'DELETE',
      });
      if (!res.ok) {
        throw new Error(await parseApiError(res, deleteFailed));
      }
    },
    onSuccess: async () => {
      for (const key of [queryKey, ...deleteAlsoInvalidates]) {
        await queryClient.invalidateQueries({ queryKey: [key] });
      }
      toast.success(deleted);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('common.error'));
    },
  });

  return { toggleEnabledMutation, deleteMutation };
}
