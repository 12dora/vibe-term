// 站点访问 URL 旁的候选地址：本机当前真正能被外部打开的入口（自建域名 / 中继 / 隧道 /
// 公网 IP），与分享地址同源同序。做成单选组：只画「种类 · host」，完整的 `accessUrl`（含
// `/n/<nodeId>` 转发前缀）挂在 title 与 sr-only 上——窄屏铺开长 URL 会折成三四行。
// 点一下即把完整地址写进草稿，保存仍走下方的保存按钮。
// 只读时整组仍标出生效的那条，但点不动。

import type { ShareOriginCandidate } from '@vibeterm/shared/share';
import { cn } from '@vibeterm/ui';
import { RadioGroup, RadioPill } from '@vibeterm/ui/radio-group';
import { useTranslation } from 'react-i18next';
import { originKindLabel } from './origin-kind-label';

/** 比较用：去掉末尾斜杠，host 大小写不敏感（path 仍区分大小写）。 */
function normalizeAddress(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}${url.hash}`;
  } catch {
    return trimmed;
  }
}

export function visibleSiteUrlCandidates(
  candidates: readonly ShareOriginCandidate[]
): ShareOriginCandidate[] {
  const claimed = new Set<string>();
  for (const item of candidates) {
    if (item.kind === 'site') continue;
    const key = normalizeAddress(item.accessUrl);
    if (key) claimed.add(key);
  }
  const seen = new Set<string>();
  const visible: ShareOriginCandidate[] = [];
  for (const candidate of candidates) {
    const key = normalizeAddress(candidate.accessUrl);
    if (candidate.kind === 'site' && claimed.has(key)) continue;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    visible.push(candidate);
  }
  return visible;
}

export interface SiteUrlCandidatesProps {
  candidates: readonly ShareOriginCandidate[];
  /** 字段当前的值：与它相同的候选标为选中；都对不上（自己敲的地址）时无选中项。 */
  currentValue: string;
  onSelect?: (accessUrl: string) => void;
}

export function SiteUrlCandidates({ candidates, currentValue, onSelect }: SiteUrlCandidatesProps) {
  const { t } = useTranslation();
  const visible = visibleSiteUrlCandidates(candidates);
  if (visible.length === 0) return null;
  const current = normalizeAddress(currentValue);
  const selected =
    current === ''
      ? undefined
      : visible.find((candidate) => normalizeAddress(candidate.accessUrl) === current);
  const title = t('settings.general.urlCandidates');

  return (
    <div className="space-y-1.5" data-testid="settings-site-url-candidates">
      <span className="block text-xs font-medium text-muted-foreground">{title}</span>
      <RadioGroup<string>
        className="flex flex-wrap gap-1.5"
        value={selected?.accessUrl ?? null}
        onValueChange={(accessUrl) => onSelect?.(accessUrl)}
        readOnly={!onSelect}
        aria-label={title}
      >
        {visible.map((candidate) => (
          <RadioPill
            key={`${candidate.kind}:${candidate.accessUrl}`}
            value={candidate.accessUrl}
            className={cn('min-w-0 max-w-full', !onSelect && 'cursor-default')}
            data-testid="settings-site-url-candidate"
            data-kind={candidate.kind}
          >
            <span className="truncate" title={candidate.accessUrl}>
              {originKindLabel(t, candidate)}
            </span>
            <span className="sr-only">{candidate.accessUrl}</span>
          </RadioPill>
        ))}
      </RadioGroup>
    </div>
  );
}
