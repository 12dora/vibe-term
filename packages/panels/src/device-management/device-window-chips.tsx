// 设备的窗口：卡片上一行标签（一到三个，不换行），其余在「+N」浮层；浮层与 SSH 设备共用列表。

import type { Device, SystemOverviewWindow } from '@vibeterm/shared';
import { useTmuxStore } from '@vibeterm/stores/react';
import { cn } from '@vibeterm/ui';
import { Button, buttonVariants } from '@vibeterm/ui/button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@vibeterm/ui/popover';
import { Skeleton } from '@vibeterm/ui/skeleton';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { type DeviceConnectionAdapter, useDeviceConnectionStatus } from '../device-connection';
import { DeviceStatusBadge } from '../device-status-badge';
import { useDeviceWindows } from '../device-tree/device-tree-selectors';
import { DeviceCardConnectToggle } from './device-card-connect-toggle';
import { DeviceLink } from './device-link';
import { type DeviceWindowRow, chipWindows, resolveWindowRows } from './device-overview-model';
import type { DeviceLaunch } from './use-device-launch';

export const CHIP_ROW_CLASS = 'flex h-6 min-w-0 items-center gap-1.5 text-xs text-muted-foreground';

/** 标签各自截断，合起来不换行也不撑宽卡片 */
export const CHIP_CLASS = cn(
  buttonVariants({ variant: 'ghost', size: 'xs' }),
  'min-w-0 shrink justify-start bg-muted font-normal text-foreground hover:bg-accent dark:hover:bg-accent'
);

/** 「+N」不参与截断 */
export const MORE_CHIP_CLASS = cn(CHIP_CLASS, 'shrink-0 text-muted-foreground');

export interface DeviceSummary {
  name: string;
  /** null = 当前无法得知 */
  windows: readonly string[] | null;
}

export type ReportDeviceSummary = (deviceId: string, summary: DeviceSummary | null) => void;

/** `overview` 传 null 时只认本页的实时快照（SSH 设备只在连接期间列出窗口）。 */
export function useWindowRows(
  deviceId: string,
  connection: DeviceConnectionAdapter,
  overview: readonly SystemOverviewWindow[] | null
): DeviceWindowRow[] | null {
  const status = useDeviceConnectionStatus(connection, deviceId) ?? 'disconnected';
  const live = useDeviceWindows(deviceId);
  return useMemo(() => resolveWindowRows(status, live, overview), [status, live, overview]);
}

/** 把设备名与窗口名报给宿主，供全页的窗口计数与搜索使用。 */
export function DeviceSummaryReporter({
  device,
  connection,
  overview,
  onReport,
}: {
  device: Device;
  connection: DeviceConnectionAdapter;
  overview: readonly SystemOverviewWindow[] | null;
  onReport: ReportDeviceSummary;
}) {
  const rows = useWindowRows(device.id, connection, overview);
  // 快照随终端标题频繁更新，只有名字真的变了才上报
  const names = rows ? JSON.stringify(rows.map((row) => row.name)) : null;
  const { id, name } = device;
  useEffect(() => {
    onReport(id, { name, windows: names === null ? null : (JSON.parse(names) as string[]) });
  }, [id, name, names, onReport]);
  useEffect(() => () => onReport(id, null), [id, onReport]);
  return null;
}

/** 名称在左，进程与路径在右 */
export function WindowList({
  deviceId,
  rows,
  launch,
}: {
  deviceId: string;
  rows: readonly DeviceWindowRow[];
  launch: DeviceLaunch;
}) {
  return (
    <div className="flex min-w-0 flex-col">
      {rows.map((row) => (
        <DeviceLink
          key={row.id}
          {...launch.windowLink(row)}
          data-testid={`device-window-${deviceId}-${row.id}`}
          title={[row.name, row.detail].filter(Boolean).join('\n')}
          className="flex min-w-0 items-baseline gap-3 rounded-md px-2 py-1.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:py-2.5"
        >
          <span className="max-w-[60%] shrink-0 truncate">{row.name}</span>
          <span className="ml-auto min-w-0 truncate font-mono text-xs text-muted-foreground">
            {row.detail}
          </span>
        </DeviceLink>
      ))}
    </div>
  );
}

function UnknownWindows({
  deviceId,
  connection,
  offline,
}: {
  deviceId: string;
  connection: DeviceConnectionAdapter;
  offline: boolean;
}) {
  const { t } = useTranslation();
  const troubled = useTmuxStore((state) =>
    Boolean(state.deviceErrors[deviceId] || state.deviceReconnecting[deviceId])
  );
  return (
    <div className={cn(CHIP_ROW_CLASS, 'justify-between')}>
      {troubled ? (
        <DeviceStatusBadge deviceId={deviceId} />
      ) : (
        <span>{t('devices.overview.notConnected')}</span>
      )}
      <DeviceCardConnectToggle
        deviceId={deviceId}
        connection={connection}
        offline={offline}
        disabled={offline}
        size="xs"
      />
    </div>
  );
}

export function DeviceWindowChips({
  device,
  connection,
  overview,
  loading,
  offline,
  launch,
}: {
  device: Device;
  connection: DeviceConnectionAdapter;
  overview: readonly SystemOverviewWindow[] | null;
  /** 概览接口的第一份回答还没到 */
  loading: boolean;
  /** 节点正在重启：连接按钮禁用 */
  offline: boolean;
  launch: DeviceLaunch;
}) {
  const { t } = useTranslation();
  const rows = useWindowRows(device.id, connection, overview);

  if (!rows) {
    return loading ? (
      <ChipRowSkeleton />
    ) : (
      <UnknownWindows deviceId={device.id} connection={connection} offline={offline} />
    );
  }
  if (rows.length === 0) {
    return <div className={CHIP_ROW_CLASS}>{t('devices.overview.noWindows')}</div>;
  }
  const chips = chipWindows(rows);
  const rest = rows.length - chips.length;
  return (
    <div className={CHIP_ROW_CLASS} data-testid={`device-windows-${device.id}`}>
      {chips.map((row) => (
        <DeviceLink
          key={row.id}
          {...launch.windowLink(row)}
          data-testid={`device-window-chip-${device.id}-${row.id}`}
          title={[row.name, row.detail].filter(Boolean).join('\n')}
          className={CHIP_CLASS}
        >
          <span className="truncate">{row.label}</span>
        </DeviceLink>
      ))}
      {rest > 0 && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className={MORE_CHIP_CLASS}
                data-testid={`device-windows-more-${device.id}`}
                aria-label={t('devices.overview.allWindows', { n: rows.length })}
              />
            }
          >
            +{rest}
          </PopoverTrigger>
          <PopoverContent align="end" className="w-88 p-1.5">
            <PopoverTitle className="px-2 py-1 text-xs text-muted-foreground">
              {t('devices.overview.allWindows', { n: rows.length })}
            </PopoverTitle>
            <WindowList deviceId={device.id} rows={rows} launch={launch} />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

export function ChipRowSkeleton() {
  return (
    <div className={CHIP_ROW_CLASS} aria-hidden="true">
      <Skeleton className="h-5 w-16" />
      <Skeleton className="h-5 w-12" />
    </div>
  );
}
