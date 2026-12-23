// 概览里的一台机器：在线的是一张卡片，离线的只占一行。
//
// `hidden` 只藏不卸：搜索与筛选要用卡片上报的窗口名，卸掉就再也匹配不回来，
// 同时也免得每敲一个字就重建一批运行时。

import { useGlobalDevice } from '@/components/global-device-provider';
import { reachLabelKey } from '@/node/link-badge';
import { nodeRelativeTime } from '@/node/node-address';
import { NodeRuntimeScope } from '@/node/node-runtime-scope';
import { useMinuteClock } from '@/node/node-view-model';
import {
  type AddDeviceHandle,
  type DeviceSummary,
  NodeCardFrame,
  NodeCardHeader,
  type NodeCardLink,
  NodeCardSkeleton,
  NodeOverviewCard,
  OfflineNodeMenu,
} from '@vibeterm/panels/device-management';
import type { Device } from '@vibeterm/shared';
import { type Ref, memo, useCallback, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { offlineDevices, writeDeviceSnapshot } from './device-snapshot-store';
import { NodeAccessNotice } from './node-access-notice';
import { nodeDeviceContext } from './node-device-group';
import {
  type NodeDeviceGroupEntry,
  isNodeAccessBlocked,
  sameNodeEntry,
  useAddDeviceRegistration,
  useNodeGroupState,
} from './node-group-state';
import { NodeUpgradeMenu, NodeUpgradeMenuItem, NodeUpgradeTag } from './node-upgrade-controls';

export const NODE_GRID_CLASS =
  'grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,15.5rem),1fr))] gap-2.5';

export type ReportNodeDevice = (
  nodeId: string,
  deviceId: string,
  summary: DeviceSummary | null
) => void;

export interface NodeCardProps {
  node: NodeDeviceGroupEntry;
  /** false = standalone：标题用设备名，不写链路 */
  mesh: boolean;
  hidden: boolean;
  onReport: ReportNodeDevice;
}

function sameProps(a: NodeCardProps, b: NodeCardProps): boolean {
  return (
    a.mesh === b.mesh &&
    a.hidden === b.hidden &&
    a.onReport === b.onReport &&
    sameNodeEntry(a.node, b.node)
  );
}

/** 与链路徽标同一套措辞；到达路径未知时不写。 */
function useNodeLink(node: NodeDeviceGroupEntry): NodeCardLink | null {
  const { t } = useTranslation();
  if (node.isSelf) return { label: t('nodes.badge.local'), rttMs: null };
  return node.reach ? { label: t(reachLabelKey(node.reach)), rttMs: node.rttMs } : null;
}

/** 连接适配器只能在该 node 的 `NodeRuntimeScope` 内部取，所以单独成一个组件。 */
function ReadyNodeCard({
  node,
  mesh,
  onReport,
  link,
  offline,
  cardRef,
}: Omit<NodeCardProps, 'hidden'> & {
  link: NodeCardLink | null;
  offline: boolean;
  cardRef: Ref<AddDeviceHandle>;
}) {
  const { connection } = useGlobalDevice();
  const { id, runtimeNodeId, name, isSelf } = node;
  const nodeContext = useMemo(
    () => nodeDeviceContext({ runtimeNodeId, name, isSelf }),
    [runtimeNodeId, name, isSelf]
  );
  const onDevicesLoaded = useCallback(
    (devices: Device[]) => writeDeviceSnapshot(runtimeNodeId, devices),
    [runtimeNodeId]
  );
  const onDeviceSummary = useCallback(
    (deviceId: string, summary: DeviceSummary | null) => onReport(runtimeNodeId, deviceId, summary),
    [onReport, runtimeNodeId]
  );
  return (
    <NodeOverviewCard
      ref={cardRef}
      nodeContext={nodeContext}
      connection={connection}
      slots={{
        tag: <NodeUpgradeTag nodeId={id} name={name} />,
        menuItems: <NodeUpgradeMenuItem nodeId={id} />,
        menu: <NodeUpgradeMenu nodeId={id} name={name} />,
      }}
      offline={offline}
      link={mesh ? link : null}
      titleFromDevice={!mesh}
      // entry 自身保留全局事件：外壳右上角的「添加设备」作用于 self。
      listenOpenAddDeviceEvent={isSelf}
      onDevicesLoaded={onDevicesLoaded}
      onDeviceSummary={onDeviceSummary}
    />
  );
}

export const NodeCard = memo(function NodeCard({ node, mesh, hidden, onReport }: NodeCardProps) {
  const { state, gate } = useNodeGroupState(node);
  const cardRef = useAddDeviceRegistration(node, state);
  const link = useNodeLink(node);
  const { runtimeNodeId } = node;
  const restarting = state === 'offline' && node.restarting === true;
  return (
    <section
      data-testid={`devices-node-group-${runtimeNodeId}`}
      data-state={state}
      hidden={hidden}
      className="flex min-w-0 flex-col"
    >
      {state === 'ready' || restarting ? (
        <div
          data-testid={`devices-node-panel-${runtimeNodeId}`}
          className="flex min-w-0 flex-1 flex-col"
        >
          <NodeRuntimeScope nodeId={runtimeNodeId} offline={restarting}>
            <ReadyNodeCard
              node={node}
              mesh={mesh}
              onReport={onReport}
              link={link}
              offline={restarting}
              cardRef={cardRef}
            />
          </NodeRuntimeScope>
        </div>
      ) : isNodeAccessBlocked(state) ? (
        <NodeCardFrame>
          <NodeCardHeader
            nodeId={runtimeNodeId}
            name={node.name}
            tone={state === 'signedOut' ? 'warn' : 'error'}
            tag={<NodeUpgradeTag nodeId={node.id} name={node.name} />}
            link={link}
            actions={<NodeUpgradeMenu nodeId={node.id} name={node.name} />}
          />
          <NodeAccessNotice node={node} gate={gate} state={state} />
        </NodeCardFrame>
      ) : (
        <NodeCardSkeleton />
      )}
    </section>
  );
}, sameProps);

export const OfflineNodeRow = memo(function OfflineNodeRow({
  node,
  hidden,
  onReport,
}: NodeCardProps) {
  const { t } = useTranslation();
  const now = useMinuteClock(true);
  const { runtimeNodeId, inventory } = node;
  const devices = useMemo(
    () => offlineDevices(runtimeNodeId, inventory),
    [runtimeNodeId, inventory]
  );
  useEffect(() => {
    for (const { id, name } of devices) onReport(runtimeNodeId, id, { name, windows: null });
    return () => {
      for (const { id } of devices) onReport(runtimeNodeId, id, null);
    };
  }, [devices, onReport, runtimeNodeId]);

  const seen = nodeRelativeTime(t, node.lastSeenAt, now);
  return (
    <section
      data-testid={`devices-node-group-${runtimeNodeId}`}
      data-state="offline"
      hidden={hidden}
      className="flex h-8 min-w-0 items-center gap-2 px-1 text-sm text-muted-foreground"
    >
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-muted-foreground/50" />
      <span
        data-testid={`devices-node-header-${runtimeNodeId}`}
        title={node.name}
        className="min-w-0 truncate"
      >
        {node.name}
      </span>
      <NodeUpgradeTag nodeId={node.id} name={node.name} />
      <span
        className="ml-auto shrink-0 text-xs"
        title={node.lastSeenAt ? new Date(node.lastSeenAt).toLocaleString() : undefined}
      >
        {seen ? t('devices.overview.lastSeen', { time: seen }) : t('devices.nodes.status.offline')}
      </span>
      {devices.length > 0 ? (
        <OfflineNodeMenu nodeId={runtimeNodeId} name={node.name} devices={devices} />
      ) : (
        <span aria-hidden="true" className="w-6 shrink-0" />
      )}
    </section>
  );
}, sameProps);
