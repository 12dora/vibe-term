import { useMutation, useQueryClient } from '@tanstack/react-query';
import { parseApiError } from '@vibeterm/api-client';
import type { WeixinAccountWithStats } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { AlertTriangle, Pencil, QrCode, Send, Trash2 } from 'lucide-react';
import { Suspense, lazy, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { Switch } from '@vibeterm/ui/switch';

import { ChatCommandsBadge } from './chat-commands-badge';

// 扫码登录弹层带着 qrcode.react，而绑定是低频动作：切成独立 chunk，
// 通知设置那一页的首屏不必为它买单。
const WeixinAccountLoginModal = lazy(() =>
  import('./weixin-account-login-modal').then((m) => ({ default: m.WeixinAccountLoginModal }))
);

/**
 * 首次点开才挂载登录弹层；之后即使关掉也留着，卸载会掐掉 Dialog 自己的关闭动画。
 */
function WeixinLoginModalMount({
  open,
  onOpenChange,
  accountId,
  accountName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountId: string;
  accountName: string;
}) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <WeixinAccountLoginModal
        open={open}
        onOpenChange={onOpenChange}
        accountId={accountId}
        accountName={accountName}
      />
    </Suspense>
  );
}

interface WeixinAccountRowProps {
  account: WeixinAccountWithStats;
  onEdit: (account: WeixinAccountWithStats) => void;
}

function ReactivationBadge({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  return (
    <span
      className="flex shrink-0 items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-xs font-medium text-destructive"
      title={t('weixin.reactivationHint')}
      data-testid={`weixin-account-needs-reactivation-${accountId}`}
    >
      <AlertTriangle className="h-3.5 w-3.5" />
      {t('weixin.needsReactivation')}
    </span>
  );
}

export function WeixinAccountRow({ account, onEdit }: WeixinAccountRowProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { apiClient } = useRuntime();
  const [showLogin, setShowLogin] = useState(false);

  const bound = account.loggedIn && account.authorizedCount > 0;

  const toggleEnabledMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const res = await apiClient.fetch(`/api/settings/weixin/accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        throw new Error(await parseApiError(res, t('weixin.updateFailed')));
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['weixin-accounts'] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('common.error'));
    },
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      const res = await apiClient.fetch(`/api/settings/weixin/accounts/${account.id}/test`, {
        method: 'POST',
      });
      if (!res.ok) {
        throw new Error(await parseApiError(res, t('weixin.testMessageFailed')));
      }
    },
    onSuccess: () => {
      toast.success(t('weixin.testMessageSent'));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('weixin.testMessageFailed'));
    },
  });

  const deleteAccountMutation = useMutation({
    mutationFn: async () => {
      const res = await apiClient.fetch(`/api/settings/weixin/accounts/${account.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        throw new Error(await parseApiError(res, t('weixin.deleteFailed')));
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['weixin-accounts'] });
      toast.success(t('weixin.accountDeleted'));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('common.error'));
    },
  });

  const stateBadge = !account.loggedIn
    ? { label: t('weixin.notLoggedIn'), tone: 'muted' as const }
    : bound
      ? { label: t('weixin.bound'), tone: 'success' as const }
      : { label: t('weixin.unbound'), tone: 'muted' as const };

  return (
    <div
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
      data-testid={`weixin-account-card-${account.id}`}
      data-account-name={account.name}
    >
      <div className="flex min-w-0 items-center gap-3">
        <Switch
          checked={account.enabled}
          disabled={toggleEnabledMutation.isPending}
          onCheckedChange={(checked) => toggleEnabledMutation.mutate(Boolean(checked))}
          data-testid={`weixin-account-enabled-${account.id}`}
        />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium" title={account.name}>
              {account.name}
            </span>
            <span
              className={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-xs font-medium',
                stateBadge.tone === 'success'
                  ? 'bg-success-soft text-success'
                  : 'bg-muted text-muted-foreground'
              )}
              data-testid={`weixin-account-login-state-${account.id}`}
            >
              {stateBadge.label}
            </span>
            <ChatCommandsBadge
              namespace="weixin"
              allowCommands={account.allowCommands}
              testId={`weixin-account-commands-${account.id}`}
            />
            {bound && account.needsReactivationCount > 0 && (
              <ReactivationBadge accountId={account.id} />
            )}
          </div>
          {bound && account.needsReactivationCount > 0 && (
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t('weixin.reactivationHint')}
            </div>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
        {bound ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              data-testid={`weixin-account-relogin-${account.id}`}
              onClick={() => setShowLogin(true)}
            >
              <QrCode className="h-4 w-4" />
              {t('weixin.relogin')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid={`weixin-account-test-${account.id}`}
              onClick={() => testMutation.mutate()}
              disabled={testMutation.isPending}
            >
              <Send className="h-4 w-4" />
              {t('weixin.testMessage')}
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            data-testid={`weixin-account-login-${account.id}`}
            onClick={() => setShowLogin(true)}
          >
            <QrCode className="h-4 w-4" />
            {t('weixin.bindAction')}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          title={t('common.edit')}
          aria-label={t('common.edit')}
          data-testid={`weixin-account-edit-${account.id}`}
          onClick={() => onEdit(account)}
        >
          <Pencil className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          title={t('weixin.deleteAccount')}
          aria-label={t('weixin.deleteAccount')}
          data-testid={`weixin-account-delete-${account.id}`}
          onClick={() => deleteAccountMutation.mutate()}
          disabled={deleteAccountMutation.isPending}
        >
          <Trash2 className="h-4 w-4 text-destructive" />
        </Button>
      </div>

      <WeixinLoginModalMount
        open={showLogin}
        onOpenChange={setShowLogin}
        accountId={account.id}
        accountName={account.name}
      />
    </div>
  );
}
