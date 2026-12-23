import { useTranslation } from 'react-i18next';

import { Button } from '@vibeterm/ui/button';
import { Notice } from '@vibeterm/ui/notice';

const BANNER_CLASS = 'mx-3 mb-1.5 shrink-0';

/** 节点离线 / 孤立会话 / pane 绑定不一致 / 运行错误四条状态横幅 */
export function AgentStatusBanners({
  isOrphan,
  showNodeOffline,
  showPaneMismatch,
  bindingValid,
  canRebind,
  errorText,
  retryText,
  sending,
  onGoToBinding,
  onRebind,
  onRetry,
}: {
  isOrphan: boolean;
  showNodeOffline: boolean;
  showPaneMismatch: boolean;
  bindingValid: boolean;
  canRebind: boolean;
  errorText: string | null;
  retryText: string | null;
  sending: boolean;
  onGoToBinding: () => void;
  onRebind: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {showNodeOffline && (
        <Notice tone="info" testId="agent-node-offline-banner" className={BANNER_CLASS}>
          {t('agent.node.offlinePaused')}
        </Notice>
      )}

      {isOrphan && (
        <Notice tone="info" testId="agent-orphan-banner" className={BANNER_CLASS}>
          {t('agent.orphan.readonly')}
        </Notice>
      )}

      {showPaneMismatch && (
        <Notice
          tone="info"
          testId="agent-pane-mismatch"
          className={BANNER_CLASS}
          action={
            (bindingValid || canRebind) && (
              <div className="flex gap-2">
                {bindingValid && (
                  <Button
                    data-testid="agent-binding-goto"
                    size="xs"
                    variant="outline"
                    onClick={onGoToBinding}
                  >
                    {t('agent.binding.goTo')}
                  </Button>
                )}
                {canRebind && (
                  <Button
                    data-testid="agent-binding-rebind"
                    size="xs"
                    variant="outline"
                    onClick={onRebind}
                  >
                    {t('agent.binding.rebind')}
                  </Button>
                )}
              </div>
            )
          }
        >
          {t('agent.binding.mismatchTitle')}
        </Notice>
      )}

      {errorText && (
        <Notice
          tone="error"
          testId="agent-error-banner"
          className={BANNER_CLASS}
          action={
            retryText &&
            !isOrphan && (
              <Button
                data-testid="agent-error-retry"
                size="xs"
                variant="outline"
                disabled={sending}
                onClick={onRetry}
              >
                {t('agent.panel.retry')}
              </Button>
            )
          }
        >
          <p className="break-words">{errorText}</p>
        </Notice>
      )}
    </>
  );
}
