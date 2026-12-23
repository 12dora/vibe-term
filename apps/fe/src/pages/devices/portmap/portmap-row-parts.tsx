// 映射列表宽表与记录卡共用的单元：目标节点名、状态、流量与行动作。

import { formatBytesFixed } from '@vibeterm/api-client';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { ByteRate } from '@vibeterm/ui/byte-rate';
import { Pause, Play, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { DialogNodeOption } from '../dialog-nodes';
import type { PortMapRow } from './use-portmap-list';

export interface PortMapListProps {
  rows: PortMapRow[];
  options: DialogNodeOption[];
  busyId: string | null;
  onToggle: (row: PortMapRow) => void;
  onDelete: (row: PortMapRow) => void;
}

/** 目标端点展示名：按真实 mesh id 找节点，找不到就退回短 id。 */
export function targetNodeName(row: PortMapRow, options: readonly DialogNodeOption[]): string {
  const option = options.find((item) => item.meshId === row.targetNodeId);
  return option?.name ?? row.targetNodeId.slice(0, 8);
}

export function PortMapState({ row }: { row: PortMapRow }) {
  const { t } = useTranslation();
  const state = row.paused ? 'paused' : row.state;
  return (
    <span className={cn('text-xs', state === 'error' && 'text-destructive')}>
      {t(`devices.portmap.state.${state}`)}
      {state === 'error' && row.error ? (
        <span className="ml-1 text-[10px]">
          {t(`devices.portmap.errors.${row.error}`, {
            defaultValue: t('devices.portmap.errors.bind_failed'),
          })}
        </span>
      ) : null}
    </span>
  );
}

/** 监听端点：非本机回环时补上监听地址。 */
export function ListenEndpoint({ row }: { row: PortMapRow }) {
  return (
    <>
      {row.nodeName}:{row.listenPort}
      {row.listenHost !== '127.0.0.1' && (
        <span className="ml-1 text-[10px] text-muted-foreground">{row.listenHost}</span>
      )}
    </>
  );
}

/**
 * 宽表里两个读数各自定宽，刷新时整列不重排；记录卡独占一行，用 `compact` 按内容排。
 * ↓ ↑ 对读屏无意义，方向靠 sr-only 文案交代。
 */
export function PortMapTraffic({ row, compact = false }: { row: PortMapRow; compact?: boolean }) {
  const { t } = useTranslation();
  const minWidthClass = compact ? 'min-w-0' : undefined;
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <span aria-hidden>↓</span>
      <span className="sr-only">{t('common.direction.in')}</span>
      <ByteRate minWidthClass={minWidthClass} data-testid={`portmap-bytes-in-${row.id}`}>
        {formatBytesFixed(row.bytesIn)}
      </ByteRate>
      <span aria-hidden>·</span>
      <span aria-hidden>↑</span>
      <span className="sr-only">{t('common.direction.out')}</span>
      <ByteRate minWidthClass={minWidthClass} data-testid={`portmap-bytes-out-${row.id}`}>
        {formatBytesFixed(row.bytesOut)}
      </ByteRate>
    </span>
  );
}

export function PortMapActions({
  row,
  busyId,
  onToggle,
  onDelete,
}: { row: PortMapRow } & Pick<PortMapListProps, 'busyId' | 'onToggle' | 'onDelete'>) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-end gap-0.5">
      <Button
        variant="ghost"
        size="icon-sm"
        data-testid={`portmap-toggle-${row.id}`}
        aria-label={t(row.paused ? 'devices.portmap.resume' : 'devices.portmap.pause')}
        title={t(row.paused ? 'devices.portmap.resume' : 'devices.portmap.pause')}
        disabled={busyId === row.id}
        onClick={() => onToggle(row)}
      >
        {row.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        data-testid={`portmap-delete-${row.id}`}
        aria-label={t('devices.portmap.delete')}
        title={t('devices.portmap.delete')}
        disabled={busyId === row.id}
        onClick={() => onDelete(row)}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
