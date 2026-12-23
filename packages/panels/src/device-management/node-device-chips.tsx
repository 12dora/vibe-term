// 节点上除主设备以外的设备（SSH 与额外的本地设备）：每台一个带状态点的标签，
// 点开浮层里才是这台设备的地址、连接开关、打开、更多菜单，以及连接期间的窗口。

import type { Device, FileRootDto } from '@vibeterm/shared';
import { cn } from '@vibeterm/ui';
import { Button, buttonVariants } from '@vibeterm/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@vibeterm/ui/popover';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type DeviceConnectionAdapter, useDeviceConnectionStatus } from '../device-connection';
import { DeviceStatusBadge } from '../device-status-badge';
import { deviceStatusDotClass } from '../device-tree/device-connection-control';
import { sshTarget } from './device-card';
import { DeviceCardConnectToggle, displayedConnectionStatus } from './device-card-connect-toggle';
import { DeviceCardMenu } from './device-card-menu';
import { DeviceLink } from './device-link';
import { chipCount } from './device-overview-model';
import {
  CHIP_CLASS,
  CHIP_ROW_CLASS,
  MORE_CHIP_CLASS,
  WindowList,
  useWindowRows,
} from './device-window-chips';
import { OverviewMenuLead } from './overview-menu-lead';
import type { DeviceDialogs } from './use-device-dialogs';
import { useDeviceLaunch } from './use-device-launch';

export interface NodeDeviceChipsProps {
  nodeId: string;
  devices: readonly Device[];
  connection: DeviceConnectionAdapter;
  roots: ReadonlyMap<string, FileRootDto>;
  dialogs: DeviceDialogs;
  /** 节点正在重启：需要连接的动作禁用，与主设备一致 */
  offline: boolean;
}

type SharedProps = Omit<NodeDeviceChipsProps, 'devices'>;

export function DevicePopoverRow({
  device,
  onLeave,
  nodeId,
  connection,
  roots,
  dialogs,
  offline,
}: SharedProps & {
  device: Device;
  /** 要打开对话框时先收起浮层 */
  onLeave: () => void;
}) {
  const { t } = useTranslation();
  const launch = useDeviceLaunch(device.id, connection, offline);
  const rows = useWindowRows(device.id, connection, null);
  const target = sshTarget(device);
  const root = roots.get(device.id);
  const leaveThen = (run: (device: Device) => void) => () => {
    onLeave();
    run(device);
  };
  return (
    <div
      data-testid="device-card"
      data-device-id={device.id}
      data-device-name={device.name}
      className="flex min-w-0 flex-col gap-1.5 not-last:border-b not-last:pb-2"
    >
      <div className="flex min-w-0 items-center gap-2 px-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium" title={device.name}>
            {device.name}
          </div>
          {target && (
            <div className="truncate font-mono text-xs text-muted-foreground" title={target}>
              {target}
            </div>
          )}
        </div>
        <DeviceCardMenu
          device={device}
          nodeId={nodeId}
          offline={offline}
          hasRoots={root !== undefined}
          onEdit={leaveThen(dialogs.edit)}
          onDelete={leaveThen(dialogs.remove)}
          onOpenFiles={dialogs.files && leaveThen(dialogs.files)}
          lead={
            <OverviewMenuLead
              device={device}
              connection={connection}
              launch={launch}
              root={root}
              offline={offline}
            />
          }
        />
      </div>
      <div className="flex min-w-0 items-center gap-1.5 px-2">
        <DeviceCardConnectToggle
          deviceId={device.id}
          connection={connection}
          offline={offline}
          disabled={offline}
        />
        <DeviceLink
          {...launch.deviceLink}
          data-testid={`device-card-open-${device.id}`}
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
        >
          {t('device.open')}
        </DeviceLink>
        <DeviceStatusBadge deviceId={device.id} className="min-w-0 shrink" />
      </div>
      {rows && rows.length > 0 && <WindowList deviceId={device.id} rows={rows} launch={launch} />}
    </div>
  );
}

function StatusDot({
  deviceId,
  connection,
  offline,
}: Pick<SharedProps, 'connection' | 'offline'> & { deviceId: string }) {
  const live = useDeviceConnectionStatus(connection, deviceId) ?? 'disconnected';
  const status = displayedConnectionStatus(live, offline);
  return (
    <span
      aria-hidden="true"
      data-status={status}
      className={cn('size-1.5 shrink-0 rounded-full', deviceStatusDotClass(status))}
    />
  );
}

function DeviceChip({ device, ...shared }: SharedProps & { device: Device }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            className={CHIP_CLASS}
            data-testid={`device-chip-${device.id}`}
            title={device.name}
          />
        }
      >
        <StatusDot deviceId={device.id} connection={shared.connection} offline={shared.offline} />
        <span className="truncate">{device.name}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 px-1.5 py-2.5">
        <DevicePopoverRow device={device} onLeave={() => setOpen(false)} {...shared} />
      </PopoverContent>
    </Popover>
  );
}

export function NodeDeviceChips({ devices, ...shared }: NodeDeviceChipsProps) {
  const { t } = useTranslation();
  const [moreOpen, setMoreOpen] = useState(false);
  const shown = chipCount(devices.map((device) => device.name));
  const rest = devices.slice(shown);
  return (
    <div className={CHIP_ROW_CLASS}>
      {devices.slice(0, shown).map((device) => (
        <DeviceChip key={device.id} device={device} {...shared} />
      ))}
      {rest.length > 0 && (
        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className={MORE_CHIP_CLASS}
                data-testid={`devices-more-chips-${shared.nodeId}`}
                aria-label={t('devices.overview.moreDevices', { n: rest.length })}
              />
            }
          >
            +{rest.length}
          </PopoverTrigger>
          <PopoverContent align="end" className="flex w-80 flex-col gap-2.5 px-1.5 py-2.5">
            {rest.map((device) => (
              <DevicePopoverRow
                key={device.id}
                device={device}
                onLeave={() => setMoreOpen(false)}
                {...shared}
              />
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
