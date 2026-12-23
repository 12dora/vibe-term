// 概览卡片「更多」菜单的前半段：系统信息与会话名（灰字），以及打开 / 新建窗口 / 文件 / 连接。

import type { Device, FileRootDto } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@vibeterm/ui/dropdown-menu';
import { ArrowUpRight, FolderOpen, Link2, Link2Off, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type DeviceConnectionAdapter, useDeviceConnectionStatus } from '../device-connection';
import { openExplorerAt } from '../files/open-explorer';
import { deviceConnectAction } from './device-card-connect-toggle';
import { DeviceLink } from './device-link';
import type { DeviceLaunch } from './use-device-launch';

export interface OverviewMenuLeadProps {
  device: Device;
  connection: DeviceConnectionAdapter;
  launch: DeviceLaunch;
  root: FileRootDto | undefined;
  /** 系统与运行时长；浮层里的设备不带 */
  systemLine?: string | null;
  /** 节点暂时连不上：只留得住的动作可点 */
  offline?: boolean;
  /** 排在连接动作之后的宿主动作 */
  children?: ReactNode;
}

function ConnectionItem({
  device,
  connection,
  offline,
}: Pick<OverviewMenuLeadProps, 'device' | 'connection' | 'offline'>) {
  const { t } = useTranslation();
  const action = deviceConnectAction(
    useDeviceConnectionStatus(connection, device.id) ?? 'disconnected'
  );
  const connected = action === 'disconnect';
  return (
    <DropdownMenuItem
      data-testid={`device-card-connection-${device.id}`}
      disabled={offline || action === 'pending'}
      onClick={() => (connected ? connection.disconnect(device.id) : connection.connect(device.id))}
    >
      {connected ? <Link2Off className="h-4 w-4" /> : <Link2 className="h-4 w-4" />}
      {t(connected ? 'device.disconnect' : 'device.connect')}
    </DropdownMenuItem>
  );
}

export function OverviewMenuLead({
  device,
  connection,
  launch,
  root,
  systemLine,
  offline = false,
  children,
}: OverviewMenuLeadProps) {
  const { t } = useTranslation();
  const runtime = useRuntime();
  const info = [
    systemLine,
    device.session && t('devices.overview.session', { name: device.session }),
  ].filter((line): line is string => Boolean(line));
  return (
    <>
      {info.length > 0 && (
        <DropdownMenuLabel className="font-normal">
          {info.map((line) => (
            <div key={line} className="max-w-60 truncate" title={line}>
              {line}
            </div>
          ))}
        </DropdownMenuLabel>
      )}
      <DropdownMenuItem disabled={offline} render={<DeviceLink {...launch.deviceLink} />}>
        <ArrowUpRight className="h-4 w-4" />
        {t('device.open')}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={offline || launch.creating} onClick={launch.createWindow}>
        <Plus className="h-4 w-4" />
        {t('window.new')}
      </DropdownMenuItem>
      {root?.enabled && runtime.features.filesUi && (
        <DropdownMenuItem
          data-testid={`device-card-explorer-${device.id}`}
          disabled={offline}
          onClick={() => openExplorerAt(runtime, root.id, root.path)}
        >
          <FolderOpen className="h-4 w-4" />
          {t('files.title')}
        </DropdownMenuItem>
      )}
      <ConnectionItem device={device} connection={connection} offline={offline} />
      {children}
      <DropdownMenuSeparator />
    </>
  );
}
