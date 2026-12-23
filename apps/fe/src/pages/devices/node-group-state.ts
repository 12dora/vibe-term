// 设备页里「一个 node」的数据与状态：mesh 列表 → 条目、登录门闸 → 档位、「添加设备」目标登记。
// 整理模式的分节与概览卡片共用。

import { nodeSignInState } from '@/auth/node-signin-state';
import type { LoginFailureCode } from '@/auth/session-key-store';
import { type NodeLoginGate, useNodeLoginGate } from '@/auth/use-node-login';
import { finiteRtt } from '@/node/link-badge';
import { isMeshNodePaused } from '@/node/merge-nodes';
import { SELF_NODE_ID } from '@vibeterm/api-client';
import type { MeshNode, MeshNodeReach } from '@vibeterm/api-client/auth/index';
import type { AddDeviceHandle, AddDevicePreset } from '@vibeterm/panels/device-management';
import { type RefObject, useCallback, useEffect, useRef } from 'react';
import { registerAddDeviceTarget } from './add-device-targets';

export interface NodeDeviceGroupEntry {
  /** mesh 列表里的真实 node id。 */
  id: string;
  /** 路由 / 运行时 id：entry 自身为 `self`（保持旧路由）。 */
  runtimeNodeId: string;
  name: string;
  online: boolean;
  loggedIn: boolean;
  isSelf: boolean;
  inventory: unknown;
  /** 到达路径与往返毫秒数；离线或未测得为 null。 */
  reach: MeshNodeReach;
  rttMs: number | null;
  lastSeenAt: number | null;
  /** 正在升级、因重启而暂时离线：仍按卡片显示。 */
  restarting?: boolean;
  /** 网关说这台的状态块还没解开：名字与设备都还不作数，先画占位。 */
  pending?: boolean;
}

export type NodeDeviceGroupState = 'pending' | 'offline' | 'unreachable' | 'signedOut' | 'ready';

/** 在线但还进不去：只能给登录或重试入口，不挂运行时。 */
export function isNodeAccessBlocked(
  state: NodeDeviceGroupState
): state is 'unreachable' | 'signedOut' {
  return state === 'unreachable' || state === 'signedOut';
}

/**
 * 待同步且还打不通时才算 `pending`：链路已经通的那台读到的是真实设备，
 * 不能拿占位把它盖掉。
 *
 * `loginFailure` 是这台 node 最近一次静默登录的失败码：传输层失败落 `unreachable`，
 * 其余（含还没失败过）落 `signedOut`。判定本身收敛在 `nodeSignInState`，与节点管理表同源。
 */
export function nodeDeviceGroupState(
  node: NodeDeviceGroupEntry,
  loginFailure?: LoginFailureCode | null
): NodeDeviceGroupState {
  if (node.pending && !node.online) return 'pending';
  return nodeSignInState({
    online: node.online,
    loggedIn: node.loggedIn,
    failureCode: loginFailure ?? null,
  });
}

/** 升级到新版本时节点会离线几秒，这段时间里它不该掉进离线列表。 */
export function markRestarting(
  nodes: NodeDeviceGroupEntry[],
  upgradingIds: ReadonlySet<string>
): NodeDeviceGroupEntry[] {
  if (!nodes.some((node) => !node.online && upgradingIds.has(node.id))) return nodes;
  return nodes.map((node) =>
    !node.online && upgradingIds.has(node.id) ? { ...node, restarting: true } : node
  );
}

/** mesh 节点列表 → 设备页分组：entry 自身排最前，其余按名称排序。 */
export function toNodeDeviceGroups(
  nodes: MeshNode[],
  entryNodeId: string | null,
  pendingIds?: ReadonlySet<string>
): NodeDeviceGroupEntry[] {
  const entries = nodes
    .filter((node) => !isMeshNodePaused(node))
    .map((node) => {
      const isSelf = entryNodeId != null && node.id === entryNodeId;
      return {
        id: node.id,
        runtimeNodeId: isSelf ? SELF_NODE_ID : node.id,
        name: node.name,
        online: node.online,
        // self 永远视为已登录：本地 UI 已经过 localUiGuard，再显示登录按钮是死循环。
        loggedIn: isSelf ? true : node.loggedIn,
        isSelf,
        inventory: node.inventory ?? null,
        reach: node.reach,
        rttMs: finiteRtt(node.rttMs ?? null),
        // 只给离线行显示；在线时它随每次刷新变化，不能带动卡片重渲染
        lastSeenAt: node.online ? null : (node.lastSeenAt ?? null),
        pending: !isSelf && pendingIds?.has(node.id) === true,
      } satisfies NodeDeviceGroupEntry;
    });
  return entries.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

/** REST 每刷新一次就换一份内容相同的 inventory 对象。 */
function sameInventory(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** 列表每刷新一次就换掉整份条目；逐字段比较才不会让没变的卡片跟着重渲染。 */
export function sameNodeEntry(a: NodeDeviceGroupEntry, b: NodeDeviceGroupEntry): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof NodeDeviceGroupEntry>;
  for (const key of keys) {
    if (key !== 'inventory' && a[key] !== b[key]) return false;
  }
  return sameInventory(a.inventory, b.inventory);
}

/**
 * 门闸只在「在线未登录」那一档开工；其余档位传 enabled:false，一个请求都不发，
 * 但仍然读得到别处（侧边栏、路由门闸）记下的失败，状态因此三处一致。
 */
export function useNodeGroupState(node: NodeDeviceGroupEntry): {
  state: NodeDeviceGroupState;
  gate: NodeLoginGate;
} {
  const base = nodeDeviceGroupState(node);
  const gate = useNodeLoginGate(node.runtimeNodeId, { enabled: base === 'signedOut' });
  return { state: base === 'signedOut' ? nodeDeviceGroupState(node, gate.code) : base, gate };
}

/** ready 的节点才登记：离线 / 未登录的 node 没有可用面板，顶栏也不该把它列成目标。 */
export function useAddDeviceRegistration(
  node: NodeDeviceGroupEntry,
  state: NodeDeviceGroupState
): RefObject<AddDeviceHandle | null> {
  const ref = useRef<AddDeviceHandle>(null);
  const open = useCallback((preset?: AddDevicePreset) => ref.current?.openAddDevice(preset), []);
  const { runtimeNodeId, name, isSelf } = node;
  useEffect(() => {
    if (state !== 'ready') return;
    return registerAddDeviceTarget({ runtimeNodeId, name, isSelf, open });
  }, [state, runtimeNodeId, name, isSelf, open]);
  return ref;
}
