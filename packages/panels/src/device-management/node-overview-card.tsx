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

/** 宿主给整台机器加的内容，与主设备无关 */
export interface NodeCardSlots {
  /** 紧跟名称的状态标签 */
  tag?: ReactNode;
  /** 「更多」菜单里的动作 */
  menuItems?: ReactNode;
  /** 没有主设备、因而没有「更多」菜单时，放在标题行末尾的替代入口 */
  menu?: ReactNode;
}

export interface NodeOverviewCardProps {
  nodeContext: DeviceNodeContext;
  connection: DeviceConnectionAdapter;
  slots?: NodeCardSlots;
  link?: NodeCardLink | null;
  /** 没有节点名可用（standalone）：以主设备名作标题 */
  titleFromDevice?: boolean;
  /** 暂时连不上（正在重启）：保留现有内容，不发请求，需要连接的动作禁用 */
  offline?: boolean;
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

type CardFacts = Pick<NodeOverviewCardProps, 'link'> & {
  nodeId: string;
  slots: NodeCardSlots;
  offline: boolean;
};

interface PrimaryDeviceProps {
  device: Device;
  title: string;
  facts: CardFacts;
  connection: DeviceConnectionAdapter;
  system: SystemOverviewState;
  roots: ReturnType<typeof useDeviceFileRoots>;
  dialogs: DeviceDialogs;
  children: ReactNode;
}

function PrimaryActions({
  device,
  title,
  facts,
  connection,
  system,
  roots,
  dialogs,
  launch,
}: Omit<PrimaryDeviceProps, 'children'> & { launch: DeviceLaunch }) {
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
          disabled={facts.offline || launch.creating}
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
        nodeId={facts.nodeId}
        ownerName={title}
        size="icon-xs"
        offline={facts.offline}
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
            offline={facts.offline}
          >
            {facts.slots.menuItems}
          </OverviewMenuLead>
        }
      />
    </div>
  );
}

function PrimaryDeviceCard({ title, children, ...props }: PrimaryDeviceProps) {
  const { device, facts, connection, system } = props;
  const launch = useDeviceLaunch(device.id, connection, facts.offline);
  const status = useDeviceConnectionStatus(connection, device.id);
  const troubled = facts.offline || status === 'error' || status === 'reconnecting';
  return (
    <NodeCardFrame
      data-testid="device-card"
      data-device-id={device.id}
      data-device-name={device.name}
    >
      <NodeCardHeader
        nodeId={facts.nodeId}
        tag={facts.slots.tag}
        link={facts.link}
        name={title}
        tone={troubled ? 'warn' : 'ok'}
        nameLink={{ ...launch.deviceLink, testId: `device-card-open-${device.id}` }}
        actions={<PrimaryActions {...props} title={title} launch={launch} />}
      />
      <NodeMeters overview={system.overview} loading={system.loading} />
      <DeviceWindowChips
        device={device}
        connection={connection}
        overview={overviewWindows(system.overview, device.id)}
        loading={system.loading}
        offline={facts.offline}
        launch={launch}
      />
      {children}
    </NodeCardFrame>
  );
}

function BareCard({
  title,
  facts,
  system,
  children,
}: Pick<PrimaryDeviceProps, 'title' | 'facts' | 'system' | 'children'>) {
  return (
    <NodeCardFrame>
      <NodeCardHeader
        nodeId={facts.nodeId}
        tag={facts.slots.tag}
        link={facts.link}
        name={title}
        tone={facts.offline ? 'warn' : 'ok'}
        actions={facts.slots.menu}
      />
      <NodeMeters overview={system.overview} loading={system.loading} />
      {children}
    </NodeCardFrame>
  );
}

function DeviceListNotice({
  list,
  offline,
  onAdd,
}: {
  list: ReturnType<typeof useDeviceList>;
  offline: boolean;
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
        <Button
          variant="outline"
          size="xs"
          data-testid="devices-add-empty"
          disabled={offline}
          onClick={onAdd}
        >
          {t('device.addDevice')}
        </Button>
      }
    >
      {t('device.noDevices')}
    </NodeCardNotice>
  );
}

const NO_SLOTS: NodeCardSlots = {};

export function NodeOverviewCard({
  nodeContext,
  connection,
  slots = NO_SLOTS,
  link,
  titleFromDevice = false,
  offline = false,
  listenOpenAddDeviceEvent = false,
  onDevicesLoaded,
  onDeviceSummary,
  ref,
}: NodeOverviewCardProps) {
  const nodeId = nodeContext.runtimeNodeId;
  const list = useDeviceList({ devicesQueryKey, offline, onDevicesLoaded });
  const system = useSystemOverview(offline);
  const roots = useDeviceFileRoots(nodeId, offline);
  const { primary, others } = useMemo(() => splitPrimaryDevice(list.devices), [list.devices]);
  const add = useAddDeviceDialog({
    ref,
    listen: listenOpenAddDeviceEvent && !offline,
    offline,
    nodeContext,
    queryKey: devicesQueryKey,
  });
  const { dialogs, element } = useDeviceDialogs(nodeContext, devicesQueryKey, offline);

  const facts = { nodeId, slots, link, offline };
  const title = titleFromDevice && primary ? primary.name : nodeContext.name;
  const chips = others.length > 0 && (
    <NodeDeviceChips
      nodeId={nodeId}
      devices={others}
      connection={connection}
      roots={roots}
      dialogs={dialogs}
      offline={offline}
    />
  );

  return (
    <>
      {primary ? (
        <PrimaryDeviceCard
          key={primary.id}
          device={primary}
          title={title}
          facts={facts}
          connection={connection}
          system={system}
          roots={roots}
          dialogs={dialogs}
        >
          {chips}
        </PrimaryDeviceCard>
      ) : (
        <BareCard title={title} facts={facts} system={system}>
          {chips || (
            <DeviceListNotice list={list} offline={offline} onAdd={() => add.openAddDevice()} />
          )}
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
