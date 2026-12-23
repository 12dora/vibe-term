// 设备页各卡片的升级状态。控制器在按需加载的 `node-upgrade-host` 里，这里只有它发布的结果：
// 卡片按节点 id 订阅，某一台的进度变化不会带动其余卡片重渲染。

import { createContext, use, useSyncExternalStore } from 'react';
import { shallow } from 'zustand/vanilla/shallow';

/** 一台机器此刻要显示的升级状态；没有新版本、也没有升级在跑时不存在。 */
export type NodeUpgradeView =
  | { kind: 'available'; hint: string; disabled: boolean }
  | {
      kind: 'running';
      text: string;
      /** 带字节数的完整进度 */
      detail: string;
      /** 此刻能否停止；`cancelling` 是停止请求已发出 */
      cancel: 'allowed' | 'cancelling' | null;
    }
  | { kind: 'failed'; error: string; retryable: boolean };

export interface NodeUpgradeSummary {
  /** 「全部升级」的台数 */
  eligible: number;
  /** 暂时不能点的原因 */
  blockedHint: string | null;
  running: boolean;
  completed: number;
  total: number;
}

export interface NodeUpgradeCommands {
  start: (nodeId: string) => void;
  cancel: (nodeId: string) => void;
  startAll: () => void;
}

export interface NodeUpgradeSnapshot {
  views: ReadonlyMap<string, NodeUpgradeView>;
  summary: NodeUpgradeSummary;
}

export const EMPTY_UPGRADE_SNAPSHOT: NodeUpgradeSnapshot = {
  views: new Map(),
  summary: { eligible: 0, blockedHint: null, running: false, completed: 0, total: 0 },
};

export interface NodeUpgradeStore {
  /** 内容没变的条目保留原引用，订阅它的组件不重渲染 */
  publish: (next: NodeUpgradeSnapshot, commands: NodeUpgradeCommands | null) => void;
  view: (nodeId: string) => NodeUpgradeView | null;
  summary: () => NodeUpgradeSummary;
  /** 升级还在跑的节点 */
  runningIds: () => ReadonlySet<string>;
  commands: () => NodeUpgradeCommands | null;
  subscribe: (onChange: () => void) => () => void;
}

const keep = <T>(previous: T, next: T): T => (shallow(previous, next) ? previous : next);

export function createNodeUpgradeStore(): NodeUpgradeStore {
  let { views, summary } = EMPTY_UPGRADE_SNAPSHOT;
  let runningIds: ReadonlySet<string> = new Set();
  let commands: NodeUpgradeCommands | null = null;
  const listeners = new Set<() => void>();
  return {
    publish(next, nextCommands) {
      commands = nextCommands;
      const merged = new Map(
        [...next.views].map(([id, view]) => [id, keep(views.get(id) ?? view, view)])
      );
      const running = [...merged].filter(([, view]) => view.kind === 'running');
      const nextViews = keep<NodeUpgradeSnapshot['views']>(views, merged);
      const nextSummary = keep(summary, next.summary);
      if (nextViews === views && nextSummary === summary) return;
      views = nextViews;
      summary = nextSummary;
      runningIds = keep(runningIds, new Set(running.map(([id]) => id)));
      for (const listener of listeners) listener();
    },
    view: (nodeId) => views.get(nodeId) ?? null,
    summary: () => summary,
    runningIds: () => runningIds,
    commands: () => commands,
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
}

export const NodeUpgradeContext = createContext<NodeUpgradeStore>(createNodeUpgradeStore());

function useUpgradeSelector<T>(select: (store: NodeUpgradeStore) => T): T {
  const store = use(NodeUpgradeContext);
  const snapshot = () => select(store);
  return useSyncExternalStore(store.subscribe, snapshot, snapshot);
}

export const useNodeUpgradeView = (nodeId: string): NodeUpgradeView | null =>
  useUpgradeSelector((store) => store.view(nodeId));

export const useNodeUpgradeSummary = (): NodeUpgradeSummary =>
  useUpgradeSelector((store) => store.summary());

export const useRunningUpgradeIds = (): ReadonlySet<string> =>
  useUpgradeSelector((store) => store.runningIds());
