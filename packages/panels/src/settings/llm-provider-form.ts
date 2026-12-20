import { useQueryClient } from '@tanstack/react-query';
import type { LlmProviderDto, LlmProviderProtocol } from '@vibeterm/shared';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

/** 改接口地址或协议后已存的 API Key 不能沿用，必须同时重新输入（网关同口径，否则 400 `API_KEY_REQUIRED`）。 */
export function apiKeyRequiredOnEdit(
  provider: Pick<LlmProviderDto, 'baseUrl' | 'protocol'>,
  draft: { baseUrl: string; protocol: LlmProviderProtocol }
): boolean {
  return draft.baseUrl.trim() !== provider.baseUrl || draft.protocol !== provider.protocol;
}

export function useLlmProviderSaveSuccess(onOpenChange: (open: boolean) => void) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  return async (data: { modelsError?: string | null }) => {
    await queryClient.invalidateQueries({ queryKey: ['llm-providers'] });
    if (data.modelsError) {
      toast.warning(t('settings.llm.modelsFetchFailed', { error: data.modelsError }));
    } else {
      toast.success(t('common.success'));
    }
    onOpenChange(false);
  };
}
