// 全页的设备名 / 窗口名索引，以及据此做的计数、搜索与筛选。
//
// 每个节点有自己的运行时与查询缓存，页面顶层读不到它们；卡片把名字报上来，工具栏订阅这一份。

import type { OnlineFilter } from '@/lib/online-filter';
import type { DeviceSummary } from '@vibeterm/panels/device-management';
import type { NodeDeviceGroupEntry } from './node-group-state';

export type OverviewSnapshot = ReadonlyMap<string, ReadonlyMap<string, DeviceSummary>>;

export interface OverviewIndex {
  report: (nodeId: string, deviceId: string, summary: DeviceSummary | null) => void;
  getSnapshot: () => OverviewSnapshot;
  subscribe: (onChange: () => void) => () => void;
}

export function createOverviewIndex(): OverviewIndex {
  let snapshot: OverviewSnapshot = new Map();
  const listeners = new Set<() => void>();
  return {
    report(nodeId, deviceId, summary) {
      const devices = new Map(snapshot.get(nodeId));
      if (summary) devices.set(deviceId, summary);
      else if (!devices.delete(deviceId)) return;
      const next = new Map(snapshot);
      if (devices.size > 0) next.set(nodeId, devices);
      else next.delete(nodeId);
      snapshot = next;
      for (const listener of listeners) listener();
    },
    getSnapshot: () => snapshot,
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
}

/** 还没同步到的节点画占位卡片，正在重启的保留原来的卡片，都不算离线。 */
export function isOfflineNode(node: NodeDeviceGroupEntry): boolean {
  return !node.online && !node.pending && !node.restarting;
}

function isOnlineNode(node: NodeDeviceGroupEntry): boolean {
  return node.online || node.restarting === true;
}

export function overviewCounts(
  nodes: readonly NodeDeviceGroupEntry[],
  snapshot: OverviewSnapshot
): { total: number; online: number; windows: number } {
  let windows = 0;
  for (const devices of snapshot.values()) {
    for (const device of devices.values()) windows += device.windows?.length ?? 0;
  }
  return { total: nodes.length, online: nodes.filter(isOnlineNode).length, windows };
}

export function matchesOverview(
  node: NodeDeviceGroupEntry,
  snapshot: OverviewSnapshot,
  { query, filter }: { query: string; filter: OnlineFilter }
): boolean {
  if (filter === 'online' && !isOnlineNode(node)) return false;
  if (filter === 'offline' && !isOfflineNode(node)) return false;
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  const names = [node.name];
  for (const device of snapshot.get(node.runtimeNodeId)?.values() ?? []) {
    names.push(device.name, ...(device.windows ?? []));
  }
  return names.some((name) => name.toLocaleLowerCase().includes(needle));
}
