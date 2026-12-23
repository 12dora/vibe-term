// 整理模式里的「一个 node」全宽分节：分组头（把手 / 名称）+ 该节点可排序的设备行。
//
//   - 在线且已登录、离线：挂该 node 的运行时，渲染设备管理面板。ready→offline 翻转不卸载子树，
//     面板切到 offline 模式（不再拉列表，设备来自 query 缓存 / 本地快照 / 节点 inventory）；
//   - 在线但未登录 / 打不通：只有一行说明（见 `node-access-notice`），不建运行时，
//     避免每次渲染都撞 4401。

import { useGlobalDevice } from '@/components/global-device-provider';
import { NodeRuntimeScope } from '@/node/node-runtime-scope';
import {
  type AddDeviceHandle,
  DeviceCardSkeleton,
  DeviceManagementPanel,
  type DeviceNodeContext,
} from '@vibeterm/panels/device-management';
import { NodeBadge } from '@vibeterm/panels/device-tree';
import type { Device } from '@vibeterm/shared';
import { type ReactNode, type Ref, useCallback, useMemo } from 'react';
import { offlineDevices, writeDeviceSnapshot } from './device-snapshot-store';
import { NodeAccessNotice } from './node-access-notice';
import {
  type NodeDeviceGroupEntry,
  isNodeAccessBlocked,
  useAddDeviceRegistration,
  useNodeGroupState,
} from './node-group-state';

function GroupHeader({
  node,
  dragControls,
}: {
  node: NodeDeviceGroupEntry;
  dragControls: ReactNode;
}) {
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 px-0.5"
      data-testid={`devices-node-header-${node.runtimeNodeId}`}
    >
      {dragControls}
      <NodeBadge
        variant="plain"
        info={{
          nodeId: node.runtimeNodeId,
          name: node.name,
          online: node.online,
          isSelf: node.isSelf,
        }}
        className={node.online ? 'text-foreground/90' : undefined}
      />
    </div>
  );
}

export function nodeDeviceContext(
  node: Pick<NodeDeviceGroupEntry, 'runtimeNodeId' | 'name' | 'isSelf'>
): DeviceNodeContext {
  return { runtimeNodeId: node.runtimeNodeId, name: node.name, isSelf: node.isSelf };
}

/**
 * 连接适配器只能在该 node 的 `NodeRuntimeScope` 内部取（scope 里挂着它自己的
 * GlobalDeviceProvider），所以桥接组件必须放在 scope 里面。
 */
function NodeDevicePanel({
  node,
  panelRef,
  nodeHeader,
  offline,
}: {
  node: NodeDeviceGroupEntry;
  nodeHeader: ReactNode;
  panelRef: Ref<AddDeviceHandle>;
  offline: boolean;
}) {
  const { connection } = useGlobalDevice();
  const { runtimeNodeId, name: nodeName, isSelf: nodeIsSelf } = node;
  // NODE_EVENT 每来一次就换一份 entry 对象，现算的 context 会穿过设备管理面板 → 列表项的
  // cardProps，把整页 `memo` 全部打穿。按真正读到的三个字段记住即可。
  const nodeContext = useMemo(
    () => nodeDeviceContext({ runtimeNodeId, name: nodeName, isSelf: nodeIsSelf }),
    [runtimeNodeId, nodeName, nodeIsSelf]
  );
  const onDevicesLoaded = useCallback(
    (devices: Device[]) => writeDeviceSnapshot(runtimeNodeId, devices),
    [runtimeNodeId]
  );
  // 只在离线时才去读快照 / inventory；在线时面板用的是真实列表
  const fallbackDevices = useMemo(
    () => (offline ? offlineDevices(runtimeNodeId, node.inventory) : undefined),
    [offline, runtimeNodeId, node.inventory]
  );
  return (
    <DeviceManagementPanel
      ref={panelRef}
      nodeContext={nodeContext}
      nodeHeader={nodeHeader}
      organizing
      connection={connection}
      offline={offline}
      fallbackDevices={fallbackDevices}
      onDevicesLoaded={onDevicesLoaded}
      // entry 自身保留全局事件：外壳右上角的「添加设备」作用于 self。
      listenOpenAddDeviceEvent={node.isSelf}
    />
  );
}

export interface NodeDeviceGroupProps {
  node: NodeDeviceGroupEntry;
  /** standalone 只有一个节点，根层直接显示设备列表，不要分组头 */
  showHeader?: boolean;
  /** 分组列表给的拖拽把手，放在分组头最左 */
  dragControls?: ReactNode;
}

export function NodeDeviceGroup({ node, showHeader = true, dragControls }: NodeDeviceGroupProps) {
  const { state, gate } = useNodeGroupState(node);
  const panelRef = useAddDeviceRegistration(node, state);
  const header =
    showHeader || dragControls != null ? (
      <GroupHeader node={node} dragControls={dragControls ?? null} />
    ) : null;
  return (
    <section
      data-testid={`devices-node-group-${node.runtimeNodeId}`}
      data-state={state}
      className="flex w-full min-w-0 flex-col gap-2"
    >
      {state !== 'ready' && state !== 'offline' && header}
      {state === 'pending' ? (
        // 状态块还没解开：这台的设备一个都不作数（快照可能是上一代的），先摆占位
        <DeviceCardSkeleton />
      ) : isNodeAccessBlocked(state) ? (
        <div className="flex rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
          <NodeAccessNotice node={node} gate={gate} state={state} />
        </div>
      ) : (
        <div
          data-testid={`devices-node-panel-${node.runtimeNodeId}`}
          data-offline={state === 'offline' ? 'true' : undefined}
        >
          <NodeRuntimeScope nodeId={node.runtimeNodeId} offline={state === 'offline'}>
            <NodeDevicePanel
              nodeHeader={header}
              node={node}
              panelRef={panelRef}
              offline={state === 'offline'}
            />
          </NodeRuntimeScope>
        </div>
      )}
    </section>
  );
}
