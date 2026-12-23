// Let's Encrypt 模式。签发是后台任务：保存只把状态置为 pending，成败要靠轮询看。
//
// 失败原因几乎全是「校验通道不通」，所以错误旁边一定要给出人话解释：
// http-01 需要公网 80 能打到本机明文端口，dns-01 需要所选 DNS 服务商的 API 密钥。

import type {
  TlsAcmeStatus,
  TlsDnsProviderId,
  TlsStatusResponse,
} from '@vibeterm/api-client/local/tls-types';
import { Badge } from '@vibeterm/ui/badge';
import { Button } from '@vibeterm/ui/button';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { Notice } from '@vibeterm/ui/notice';
import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { Switch } from '@vibeterm/ui/switch';
import { Loader2, RefreshCw, Save } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AcmeDnsFields } from './acme-dns-fields';
import { InfoRow, ListenerFields } from './parts';
import {
  type AcmeDraft,
  type AcmeDraftErrors,
  type AcmeSaveDraft,
  acmeSavePayload,
  formatTimestamp,
  validateAcmeDraft,
} from './tls-form';

/** 旧节点不下发 `acme.dns`，此时只有 Cloudflare 可能存过凭证（旧字段 `hasCloudflareToken`）。 */
function storedProvider(acme: TlsAcmeStatus | null): TlsDnsProviderId | null {
  if (acme?.dns?.provider) return acme.dns.provider;
  return acme?.hasCloudflareToken ? 'cloudflare' : null;
}

function hasStoredCredentials(acme: TlsAcmeStatus | null, provider: TlsDnsProviderId): boolean {
  if (acme?.dns) return acme.dns.provider === provider && acme.dns.hasCredentials;
  return provider === 'cloudflare' && Boolean(acme?.hasCloudflareToken);
}

const STATE_VARIANT: Record<TlsAcmeStatus['status'], 'secondary' | 'outline' | 'destructive'> = {
  idle: 'outline',
  pending: 'secondary',
  ok: 'secondary',
  error: 'destructive',
};

const CHALLENGES = [
  {
    challenge: 'http-01',
    title: 'nodes.https.acme.challengeHttp',
    hint: 'nodes.https.acme.challengeHttpHint',
  },
  {
    challenge: 'dns-01',
    title: 'nodes.https.acme.challengeDns',
    hint: 'nodes.https.acme.challengeDnsHint',
  },
] as const;

export function AcmePanel({
  status,
  defaultDomain,
  busy,
  savePending,
  renewPending,
  onSave,
  onRenew,
}: {
  status: TlsStatusResponse;
  /** 首次配置时的域名预填（取地址栏主机名，回环地址不预填）。 */
  defaultDomain: string;
  /** 保存 / 续签 / ACME 后台签发进行中：整个面板只读。 */
  busy: boolean;
  savePending: boolean;
  renewPending: boolean;
  onSave: (draft: AcmeSaveDraft) => void;
  onRenew: () => void;
}) {
  const { t } = useTranslation();
  const acme = status.acme;
  const [draft, setDraft] = useState<AcmeDraft>(() => ({
    domain: acme?.domain || defaultDomain,
    email: acme?.email ?? '',
    challenge: acme?.challenge ?? 'http-01',
    dnsProvider: storedProvider(acme) ?? 'cloudflare',
    cloudflareToken: '',
    dnspodId: '',
    dnspodToken: '',
    staging: acme?.staging ?? false,
    tlsPort: String(status.tlsPort),
    bindHost: status.bindHost,
  }));
  const [errors, setErrors] = useState<AcmeDraftErrors>({});

  const stored = hasStoredCredentials(acme, draft.dnsProvider);
  const patch = (next: Partial<AcmeDraft>) => setDraft((prev) => ({ ...prev, ...next }));

  const submit = () => {
    const next = validateAcmeDraft(draft, stored);
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    onSave(acmeSavePayload(draft));
  };

  return (
    <div className="space-y-3" data-testid="https-acme-panel">
      <p className="text-xs text-muted-foreground">{t('nodes.https.acme.intro')}</p>

      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          id="https-acme-domain"
          label={t('nodes.https.acme.domain')}
          hint={t('nodes.https.acme.domainHint')}
          {...(errors.domain ? { error: t(errors.domain) } : {})}
        >
          <Input
            id="https-acme-domain"
            data-testid="https-acme-domain"
            value={draft.domain}
            disabled={busy}
            onChange={(event) => patch({ domain: event.target.value })}
          />
        </FormField>
        <FormField
          id="https-acme-email"
          label={t('nodes.https.acme.email')}
          hint={t('nodes.https.acme.emailHint')}
          {...(errors.email ? { error: t(errors.email) } : {})}
        >
          <Input
            id="https-acme-email"
            data-testid="https-acme-email"
            type="email"
            value={draft.email}
            disabled={busy}
            onChange={(event) => patch({ email: event.target.value })}
          />
        </FormField>
      </div>

      <div className="space-y-1.5">
        <span id="https-acme-challenge-label" className="block text-sm font-medium">
          {t('nodes.https.acme.challenge')}
        </span>
        <RadioGroup<AcmeDraft['challenge']>
          className="sm:grid-cols-2"
          value={draft.challenge}
          onValueChange={(challenge) => patch({ challenge })}
          disabled={busy}
          aria-labelledby="https-acme-challenge-label"
        >
          {CHALLENGES.map(({ challenge, title, hint }) => (
            <RadioCard
              key={challenge}
              value={challenge}
              data-testid={`https-acme-challenge-${challenge}`}
              data-selected={draft.challenge === challenge ? 'true' : 'false'}
              title={t(title)}
              description={t(hint)}
            />
          ))}
        </RadioGroup>
      </div>

      {draft.challenge === 'dns-01' && (
        <AcmeDnsFields draft={draft} errors={errors} busy={busy} stored={stored} patch={patch} />
      )}

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-0.5">
          <label className="block text-sm font-medium" htmlFor="https-acme-staging">
            {t('nodes.https.acme.staging')}
          </label>
          <p className="text-xs text-muted-foreground">{t('nodes.https.acme.stagingHint')}</p>
        </div>
        <Switch
          id="https-acme-staging"
          data-testid="https-acme-staging"
          checked={draft.staging}
          disabled={busy}
          onCheckedChange={(next) => patch({ staging: Boolean(next) })}
        />
      </div>

      <ListenerFields
        idPrefix="https-acme"
        port={draft.tlsPort}
        bindHost={draft.bindHost}
        disabled={busy}
        {...(errors.port ? { portError: t(errors.port) } : {})}
        {...(errors.host ? { hostError: t(errors.host) } : {})}
        onPortChange={(tlsPort) => patch({ tlsPort })}
        onBindHostChange={(bindHost) => patch({ bindHost })}
      />

      <div className="flex justify-end">
        <Button
          type="button"
          className="w-full sm:w-auto"
          disabled={busy}
          onClick={submit}
          data-testid="https-acme-save"
        >
          {savePending ? <Loader2 className="animate-spin" /> : <Save />}
          {t('nodes.https.save')}
        </Button>
      </div>

      {acme && (
        <AcmeStatusBlock acme={acme} busy={busy} renewPending={renewPending} onRenew={onRenew} />
      )}
    </div>
  );
}

function AcmeStatusBlock({
  acme,
  busy,
  renewPending,
  onRenew,
}: {
  acme: TlsAcmeStatus;
  busy: boolean;
  renewPending: boolean;
  onRenew: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2 rounded-lg bg-muted/40 p-3" data-testid="https-acme-status">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('nodes.https.acme.statusLabel')}</span>
        <Badge variant={STATE_VARIANT[acme.status]} data-testid="https-acme-state">
          {t(`nodes.https.acme.status.${acme.status}`)}
        </Badge>
        {acme.status === 'pending' && (
          <span
            className="flex items-center gap-1 text-xs text-muted-foreground"
            data-testid="https-acme-pending"
          >
            <Loader2 className="size-3.5 animate-spin" />
            {t('nodes.https.acme.pendingHint')}
          </span>
        )}
      </div>

      <InfoRow label={t('nodes.https.acme.lastAttempt')} testId="https-acme-last-attempt">
        {formatTimestamp(acme.lastAttemptAt)}
      </InfoRow>
      <InfoRow label={t('nodes.https.acme.nextRenew')} testId="https-acme-next-renew">
        {formatTimestamp(acme.nextRenewAt)}
      </InfoRow>

      {acme.status === 'error' && (
        <Notice tone="error" testId="https-acme-error">
          <p className="break-all font-mono">
            {acme.lastError ?? t('nodes.https.errors.tls_failed')}
          </p>
          <p>
            {t(
              acme.challenge === 'http-01'
                ? 'nodes.https.acme.hints.http01'
                : 'nodes.https.acme.hints.dns01'
            )}
          </p>
          {acme.challenge === 'http-01' && <p>{t('nodes.https.acme.hints.http01Linux')}</p>}
        </Notice>
      )}

      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={onRenew}
          data-testid="https-acme-renew"
        >
          {renewPending ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          {t('nodes.https.acme.renewNow')}
        </Button>
      </div>
    </div>
  );
}
