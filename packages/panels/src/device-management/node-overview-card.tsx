// 设备页的一张概览卡片：一台在线且已登录的机器。三行——标题、负载、窗口标签；
// 挂着 SSH 设备（或不止一台本地设备）时多一行设备标签。
//
// 卡片代表节点的**主设备**：排在最前的本地设备。名称链接、「+」、更多菜单与窗口标签都属于它，
// 其余设备各自一个标签。卡片只读状态，绝不自己发起连接。

import { devicesQueryKey } from '@vibeterm/api-client';
import type { Device, SystemOverview, SystemOverviewWindow } from '@vibeterm/shared';
import { Button } from '@vibeterm/ui/button';
import { IconTooltip } from '@vibeterm/ui/icon-tooltip';
import { Loader2, Plus } from 'lucide-react';
import { type ReactNode, type Ref, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { type DeviceConnectionAdapter, useDeviceConnectionStatus } from '../device-connection';
import { DeviceCardMenu } from './device-card-menu';
import { describeDeviceLoadError, deviceLoadErrorText } from './device-load-error';
import type { DeviceNodeContext } from './device-node-context';
import { osLabel, uptimeDuration } from './device-overview-model';
import {
  ChipRowSkeleton,
  DeviceSummaryReporter,
  DeviceWindowChips,
  type ReportDeviceSummary,
} from './device-window-chips';
import {
  NodeCardFrame,
  NodeCardHeader,
  type NodeCardLink,
  NodeCardNotice,
  NodeMeters,
} from './node-card-parts';
import { NodeDeviceChips } from './node-device-chips';
import { OverviewMenuLead } from './overview-menu-lead';
import { type AddDeviceHandle, useAddDeviceDialog } from './use-add-device-dialog';
import { type DeviceDialogs, useDeviceDialogs } from './use-device-dialogs';
import { useDeviceFileRoots } from './use-device-file-roots';
import { type DeviceLaunch, useDeviceLaunch } from './use-device-launch';
import { useDeviceList } from './use-device-list';
import { type SystemOverviewState, useSystemOverview } from './use-system-overview';

export interface NodeOverviewCardProps {
  nodeContext: DeviceNodeContext;
  connection: DeviceConnectionAdapter;
  outdated?: boolean;
  link?: NodeCardLink | null;
  /** 没有节点名可用（standalone）：以主设备名作标题 */
  titleFromDevice?: boolean;
  listenOpenAddDeviceEvent?: boolean;
  onDevicesLoaded?: (devices: Device[]) => void;
  onDeviceSummary: ReportDeviceSummary;
  ref?: Ref<AddDeviceHandle>;
}

/** 主设备：排在最前的本地设备；只挂 SSH 设备的节点没有。 */
export function splitPrimaryDevice(devices: readonly Device[]): {
  primary: Device | null;
  others: Device[];
} {
  const primary = devices.find((device) => device.type === 'local') ?? null;
  return { primary, others: devices.filter((device) => device !== primary) };
}

function overviewWindows(
  overview: SystemOverview | null,
  deviceId: string
): readonly SystemOverviewWindow[] | null {
  return overview?.devices.find((device) => device.deviceId === deviceId)?.windows ?? null;
}

type HeaderFacts = Pick<NodeOverviewCardProps, 'outdated' | 'link'> & { nodeId: string };

interface PrimaryDeviceProps {
  device: Device;
  title: string;
  header: HeaderFacts;
  connection: DeviceConnectionAdapter;
  system: SystemOverviewState;
  roots: ReturnType<typeof useDeviceFileRoots>;
  dialogs: DeviceDialogs;
  children: ReactNode;
}

function PrimaryActions({
  device,
  header,
  connection,
  system,
  roots,
  dialogs,
  launch,
}: Omit<PrimaryDeviceProps, 'title' | 'children'> & { launch: DeviceLaunch }) {
  const { t } = useTranslation();
  const { overview } = system;
  const uptime = overview && uptimeDuration(overview.uptimeSec);
  const systemLine =
    overview &&
    uptime &&
    `${osLabel(overview.os)} · ${t('devices.overview.uptime', {
      duration: t(uptime.key, { value: uptime.value }),
    })}`;
  const root = roots.get(device.id);
  return (
    <div className="-mx-1 flex shrink-0 items-center">
      <IconTooltip label={t('window.new')}>
        <Button
          variant="ghost"
          size="icon-xs"
          data-testid={`device-card-new-window-${device.id}`}
          aria-label={t('window.new')}
          disabled={launch.creating}
          onClick={launch.createWindow}
        >
          {launch.creating ? (
            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
          ) : (
            <Plus className="size-4" />
          )}
        </Button>
      </IconTooltip>
      <DeviceCardMenu
        device={device}
        nodeId={header.nodeId}
        size="icon-xs"
        hasRoots={root !== undefined}
        onEdit={() => dialogs.edit(device)}
        onDelete={() => dialogs.remove(device)}
        onOpenFiles={dialogs.files && (() => dialogs.files?.(device))}
        lead={
          <OverviewMenuLead
            device={device}
            connection={connection}
            launch={launch}
            root={root}
            systemLine={systemLine}
          />
        }
      />
    </div>
  );
}

function PrimaryDeviceCard({ title, children, ...props }: PrimaryDeviceProps) {
  const { device, header, connection, system } = props;
  const launch = useDeviceLaunch(device.id, connection);
  const status = useDeviceConnectionStatus(connection, device.id);
  const troubled = status === 'error' || status === 'reconnecting';
  return (
    <NodeCardFrame
      data-testid="device-card"
      data-device-id={device.id}
      data-device-name={device.name}
    >
      <NodeCardHeader
        {...header}
        name={title}
        tone={troubled ? 'warn' : 'ok'}
        nameLink={{ ...launch.deviceLink, testId: `device-card-open-${device.id}` }}
        actions={<PrimaryActions {...props} launch={launch} />}
      />
      <NodeMeters overview={system.overview} loading={system.loading} />
      <DeviceWindowChips
        device={device}
        connection={connection}
        overview={overviewWindows(system.overview, device.id)}
        loading={system.loading}
        launch={launch}
      />
      {children}
    </NodeCardFrame>
  );
}

function BareCard({
  title,
  header,
  system,
  children,
}: Pick<PrimaryDeviceProps, 'title' | 'header' | 'system' | 'children'>) {
  return (
    <NodeCardFrame>
      <NodeCardHeader {...header} name={title} tone="ok" />
      <NodeMeters overview={system.overview} loading={system.loading} />
      {children}
    </NodeCardFrame>
  );
}

function DeviceListNotice({
  list,
  onAdd,
}: {
  list: ReturnType<typeof useDeviceList>;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  if (list.status === 'loading') return <ChipRowSkeleton />;
  if (list.status === 'error') {
    return (
      <NodeCardNotice
        tone="error"
        data-testid="devices-load-error"
        action={
          <Button variant="outline" size="xs" data-testid="devices-load-retry" onClick={list.retry}>
            {t('common.retry')}
          </Button>
        }
      >
        {deviceLoadErrorText(t, describeDeviceLoadError(list.error))}
      </NodeCardNotice>
    );
  }
  return (
    <NodeCardNotice
      action={
        <Button variant="outline" size="xs" data-testid="devices-add-empty" onClick={onAdd}>
          {t('device.addDevice')}
        </Button>
      }
    >
      {t('device.noDevices')}
    </NodeCardNotice>
  );
}

export function NodeOverviewCard({
  nodeContext,
  connection,
  outdated,
  link,
  titleFromDevice = false,
  listenOpenAddDeviceEvent = false,
  onDevicesLoaded,
  onDeviceSummary,
  ref,
}: NodeOverviewCardProps) {
  const nodeId = nodeContext.runtimeNodeId;
  const list = useDeviceList({ devicesQueryKey, offline: false, onDevicesLoaded });
  const system = useSystemOverview();
  const roots = useDeviceFileRoots(nodeId, false);
  const { primary, others } = useMemo(() => splitPrimaryDevice(list.devices), [list.devices]);
  const add = useAddDeviceDialog({
    ref,
    listen: listenOpenAddDeviceEvent,
    nodeContext,
    queryKey: devicesQueryKey,
  });
  const { dialogs, element } = useDeviceDialogs(nodeContext, devicesQueryKey);

  const header = { nodeId, outdated, link };
  const title = titleFromDevice && primary ? primary.name : nodeContext.name;
  const chips = others.length > 0 && (
    <NodeDeviceChips
      nodeId={nodeId}
      devices={others}
      connection={connection}
      roots={roots}
      dialogs={dialogs}
    />
  );

  return (
    <>
      {primary ? (
        <PrimaryDeviceCard
          key={primary.id}
          device={primary}
          title={title}
          header={header}
          connection={connection}
          system={system}
          roots={roots}
          dialogs={dialogs}
        >
          {chips}
        </PrimaryDeviceCard>
      ) : (
        <BareCard title={title} header={header} system={system}>
          {chips || <DeviceListNotice list={list} onAdd={() => add.openAddDevice()} />}
        </BareCard>
      )}
      {list.devices.map((device) => (
        <DeviceSummaryReporter
          key={device.id}
          device={device}
          connection={connection}
          overview={device === primary ? overviewWindows(system.overview, device.id) : null}
          onReport={onDeviceSummary}
        />
      ))}
      {add.dialog}
      {element}
    </>
  );
}
