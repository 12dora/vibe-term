// 概览卡片的骨架件：外框、标题行、负载三连、提示行与占位。所有形态的卡片共用同一套高度。

import type { SystemOverview } from '@vibeterm/shared';
import { formatBytes } from '@vibeterm/shared';
import { cn } from '@vibeterm/ui';
import { Skeleton } from '@vibeterm/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@vibeterm/ui/tooltip';
import { CircleArrowUp } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { METER_WARN_PERCENT, clampPercent, usagePercent } from './device-overview-model';
import { ChipRowSkeleton } from './device-window-chips';
import type { DeviceLinkProps } from './use-device-launch';

export type NodeCardTone = 'ok' | 'warn' | 'error' | 'muted';

const TONE_DOT: Record<NodeCardTone, string> = {
  ok: 'bg-success-fill',
  warn: 'bg-warning-fill',
  error: 'bg-destructive',
  muted: 'bg-muted-foreground/50',
};

export function NodeCardFrame({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        '@container flex min-h-27 min-w-0 flex-1 flex-col gap-2 rounded-xl border border-border/70 bg-card px-3 py-2.5 text-sm text-card-foreground',
        className
      )}
      {...props}
    />
  );
}

/** 链路：怎么走、往返多少。放不下时先截前者，毫秒数始终完整。 */
export interface NodeCardLink {
  label: string;
  rttMs: number | null;
}

export interface NodeCardHeaderProps {
  nodeId: string;
  name: string;
  tone: NodeCardTone;
  /** 版本落后于入口节点 */
  outdated?: boolean;
  link?: NodeCardLink | null;
  /** 有它名称就是进入终端的链接 */
  nameLink?: DeviceLinkProps & { testId: string };
  actions?: ReactNode;
}

export function NodeCardHeader({
  nodeId,
  name,
  tone,
  outdated = false,
  link,
  nameLink,
  actions,
}: NodeCardHeaderProps) {
  const { t } = useTranslation();
  const nameClass = 'min-w-10 truncate text-[15px] font-semibold leading-6';
  return (
    <div
      data-testid={`devices-node-header-${nodeId}`}
      className="flex h-6 min-w-0 items-center gap-2"
    >
      <span
        aria-hidden="true"
        data-tone={tone}
        className={cn('size-2 shrink-0 rounded-full', TONE_DOT[tone])}
      />
      {nameLink ? (
        <Link
          to={nameLink.to}
          onClick={nameLink.onClick}
          data-testid={nameLink.testId}
          title={name}
          className={cn(
            nameClass,
            'rounded-sm outline-none hover:underline focus-visible:underline'
          )}
        >
          {name}
        </Link>
      ) : (
        <span title={name} className={nameClass}>
          {name}
        </span>
      )}
      {outdated && (
        <span
          data-testid={`devices-node-outdated-${nodeId}`}
          title={t('devices.overview.outdated')}
          className="inline-flex h-5 shrink-0 items-center rounded-md bg-warning-soft px-1 text-[11px] text-warning"
        >
          <CircleArrowUp aria-hidden="true" className="size-3.5 @2xs:hidden" />
          <span className="@max-2xs:sr-only">{t('devices.overview.outdated')}</span>
        </span>
      )}
      <LinkText link={link} />
      {actions}
    </div>
  );
}

/** 三段都是标题行的直接子项：只有链路名可以压缩，毫秒数与按钮不会被长名称盖住。 */
function LinkText({ link }: { link: NodeCardLink | null | undefined }) {
  const latency = link && link.rttMs !== null ? `${Math.round(link.rttMs)} ms` : null;
  const title = [link?.label, latency].filter(Boolean).join(' ') || undefined;
  const textClass = 'whitespace-nowrap text-xs tabular-nums text-muted-foreground';
  return (
    <>
      <span title={title} className={cn(textClass, 'ml-auto min-w-0 shrink-[100] truncate')}>
        {link?.label}
      </span>
      {latency && (
        <span title={title} className={cn(textClass, '-ml-1 shrink-0')}>
          {latency}
        </span>
      )}
    </>
  );
}

function Meter({
  label,
  percent,
  loading,
  detail,
}: {
  label: string;
  percent: number | null;
  loading: boolean;
  /** 绝对值；有它才挂提示 */
  detail?: string;
}) {
  const high = percent !== null && percent >= METER_WARN_PERCENT;
  const body = (
    <>
      <div className="flex items-baseline justify-between gap-1 text-xs leading-4 text-muted-foreground">
        <span className="truncate">{label}</span>
        {loading ? (
          <Skeleton className="h-3 w-6 self-center" />
        ) : (
          <span className={cn('tabular-nums', high ? 'text-warning' : 'text-foreground')}>
            {percent === null ? '—' : `${percent}%`}
          </span>
        )}
      </div>
      <div className="mt-0.5 h-[3px] overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-(--vibeterm-motion-standard) ease-out motion-reduce:transition-none',
            high ? 'bg-warning-fill' : 'bg-muted-foreground/70'
          )}
          style={{ width: `${percent ?? 0}%` }}
        />
      </div>
    </>
  );
  if (!detail) return <div className="min-w-0">{body}</div>;
  return (
    <Tooltip>
      <TooltipTrigger render={<div />} className="min-w-0">
        {body}
      </TooltipTrigger>
      <TooltipContent>{detail}</TooltipContent>
    </Tooltip>
  );
}

function usageDetail(usage: { totalBytes: number; usedBytes: number }): string {
  return `${formatBytes(usage.usedBytes)} / ${formatBytes(usage.totalBytes)}`;
}

/** `overview` 为 null 且不在加载：旧节点或取不到，整行不出。 */
export function NodeMeters({
  overview,
  loading,
}: {
  overview: SystemOverview | null;
  loading: boolean;
}) {
  const { t } = useTranslation();
  if (!overview && !loading) return null;
  const mem = overview?.mem;
  const disk = overview?.disk;
  return (
    <div data-testid="node-meters" className="grid grid-cols-3 gap-2.5">
      <Meter
        label="CPU"
        percent={clampPercent(overview?.cpu.usagePercent ?? null)}
        loading={loading}
      />
      <Meter
        label={t('devices.overview.memory')}
        percent={mem ? usagePercent(mem) : null}
        loading={loading}
        detail={mem && usageDetail(mem)}
      />
      <Meter
        label={t('devices.overview.disk')}
        percent={disk ? usagePercent(disk) : null}
        loading={loading}
        detail={disk ? usageDetail(disk) : undefined}
      />
    </div>
  );
}

/** 一句说明加一个按钮：未登录、连不上、列表加载失败、没有设备。 */
export function NodeCardNotice({
  children,
  action,
  tone = 'muted',
  ...props
}: { children: string; action?: ReactNode; tone?: 'muted' | 'error' } & Omit<
  ComponentProps<'div'>,
  'children'
>) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2" {...props}>
      <p
        title={children}
        className={cn(
          'line-clamp-2 min-w-0 flex-1 text-xs',
          tone === 'error' ? 'text-destructive' : 'text-muted-foreground'
        )}
      >
        {children}
      </p>
      {action}
    </div>
  );
}

/** 整张卡片的占位：节点还没同步到时用。 */
export function NodeCardSkeleton() {
  return (
    <NodeCardFrame data-testid="devices-loading" aria-hidden="true">
      <div className="flex h-6 items-center gap-2">
        <Skeleton className="size-2 rounded-full" />
        <Skeleton className="h-4 w-28" />
      </div>
      <NodeMeters overview={null} loading />
      <ChipRowSkeleton />
    </NodeCardFrame>
  );
}
