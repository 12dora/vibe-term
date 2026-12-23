// 设备页的升级状态：控制器 → 显示状态的映射、逐台发布、卡片控件的静态渲染。

import { describe, expect, test } from 'bun:test';
import type { MeshNodesState, NodeRow } from '@/node/mesh-nodes';
import {
  IDLE_UPGRADE_BATCH,
  IDLE_UPGRADE_ENTRY,
  type NodeUpgradeEntry,
} from '@/node/upgrade/types';
import { eligibleUpgradeRows } from '@/node/upgrade/upgrade-batch';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  NodeUpgradeGate,
  NodeUpgradeMenu,
  NodeUpgradeTag,
  UpgradeAllButton,
} from './node-upgrade-controls';
import {
  type UpgradeState,
  nodeUpgradeSnapshot,
  upgradableRows,
  upgradeAnnouncements,
} from './node-upgrade-model';
import {
  EMPTY_UPGRADE_SNAPSHOT,
  NodeUpgradeContext,
  type NodeUpgradeStore,
  createNodeUpgradeStore,
} from './node-upgrade-store';

const LATEST = '1.3.0';
const t = (key: string, options?: Record<string, unknown>) =>
  options ? `${key}:${JSON.stringify(options)}` : key;

function row(id: string, over: Partial<NodeRow> = {}): NodeRow {
  return {
    id,
    runtimeNodeId: id,
    name: id,
    publicKey: '',
    fingerprint: '',
    online: true,
    reach: 'lan',
    transport: null,
    rttMs: null,
    version: '1.2.0',
    directCapable: false,
    loggedIn: true,
    inventory: null,
    isSelf: false,
    lastSeenAt: null,
    status: null,
    certificate: null,
    certSig: null,
    ...over,
  };
}

function upgradeState(
  entries: Record<string, Partial<NodeUpgradeEntry>> = {},
  over: Partial<UpgradeState> = {}
): UpgradeState {
  return {
    latest: { latestVersion: LATEST, changelog: null, publishedAt: null },
    entryOf: (id) => ({ ...IDLE_UPGRADE_ENTRY, ...entries[id] }),
    batch: IDLE_UPGRADE_BATCH,
    eligibleCount: (rows) => eligibleUpgradeRows(rows, LATEST).length,
    anyRunning: false,
    restoring: false,
    restoringIds: new Set(),
    ...over,
  };
}

function viewOf(target: NodeRow, state: UpgradeState) {
  return nodeUpgradeSnapshot(upgradableRows([target]), state, t).views.get(target.id) ?? null;
}

const transfer = (transferredBytes: number) =>
  ({ kind: 'download', transferredBytes, totalBytes: 100 }) as const;

describe('nodeUpgradeSnapshot', () => {
  test('可升级的判定与节点表的批量升级一致', () => {
    const state = upgradeState();
    const rows = [
      row('old'),
      row('latest', { version: LATEST }),
      row('dev', { version: '1.2.0_dev' }),
      row('unknown', { version: null }),
      row('ancient', { version: '1.0.0' }),
      row('offline', { online: false }),
      row('signed-out', { loggedIn: false }),
      row('self', { isSelf: true, loggedIn: false }),
      row('pending', { pending: true }),
      row('leaving', {
        operation: { kind: 'uninstall', phase: 'uninstalling' } as NodeRow['operation'],
      }),
    ];
    const { views, summary } = nodeUpgradeSnapshot(upgradableRows(rows), state, t);
    expect([...views.keys()]).toEqual(['old', 'self']);
    expect(summary.eligible).toBe(2);
    expect(viewOf(row('old'), state)).toEqual({
      kind: 'available',
      hint: 'nodes.upgrade.hint:{"version":"1.3.0"}',
      disabled: false,
    });
  });

  test('最新版本未知时不说可更新', () => {
    const state = upgradeState({}, { latest: null, eligibleCount: () => 0 });
    expect(viewOf(row('old'), state)).toBeNull();
  });

  test('运行中：短文案给标签，完整进度给提示；只有下载阶段能停', () => {
    const view = (entry: Partial<NodeUpgradeEntry>) => viewOf(row('a'), upgradeState({ a: entry }));
    expect(view({ phase: 'downloading', transfer: transfer(45) })).toMatchObject({
      kind: 'running',
      text: 'nodes.upgrade.stateDownloadingBytes:{"progress":"45%"}',
      cancel: 'allowed',
    });
    expect(view({ phase: 'downloading', cancelling: true })).toMatchObject({
      cancel: 'cancelling',
    });
    expect(view({ phase: 'executing' })).toMatchObject({ cancel: null });
  });

  test('重启期间离线也仍是运行中', () => {
    const state = upgradeState({ a: { phase: 'restarting' } });
    expect(viewOf(row('a', { online: false }), state)).toMatchObject({
      kind: 'running',
      text: 'nodes.upgrade.stateRestarting',
    });
  });

  test('失败留着原因，可以重试；版本已经对上就不再说失败', () => {
    const state = upgradeState({ a: { phase: 'failed', error: 'no space' } });
    expect(viewOf(row('a'), state)).toEqual({ kind: 'failed', error: 'no space', retryable: true });
    expect(viewOf(row('a', { loggedIn: false }), state)).toMatchObject({ retryable: false });
    expect(viewOf(row('a', { version: LATEST }), state)).toBeNull();
  });

  test('还在回读的节点先不给按钮；批量进行时其余节点的按钮锁住', () => {
    expect(viewOf(row('a'), upgradeState({}, { restoringIds: new Set(['a']) }))).toBeNull();
    const batch = { running: true, total: 3, completed: 1 };
    const state = upgradeState({}, { batch, anyRunning: true });
    expect(viewOf(row('a'), state)).toMatchObject({ kind: 'available', disabled: true });
    expect(nodeUpgradeSnapshot([row('a')], state, t).summary).toEqual({
      eligible: 1,
      blockedHint: 'nodes.upgrade.allBusy',
      ...batch,
    });
  });
});

function publish(store: NodeUpgradeStore, state: UpgradeState, rows = [row('a'), row('b')]) {
  store.publish(nodeUpgradeSnapshot(rows, state, t), null);
}

describe('createNodeUpgradeStore', () => {
  test('一台的进度变化不换其余节点的引用，内容没变就不通知', () => {
    const store = createNodeUpgradeStore();
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    publish(store, upgradeState({ a: { phase: 'downloading', transfer: transfer(1) } }));
    const [a, b, summary, ids] = [
      store.view('a'),
      store.view('b'),
      store.summary(),
      store.runningIds(),
    ];
    publish(store, upgradeState({ a: { phase: 'downloading', transfer: transfer(2) } }));
    expect(notified).toBe(2);
    expect(store.view('a')).not.toBe(a);
    expect(store.view('b')).toBe(b);
    expect(store.summary()).toBe(summary);
    expect(store.runningIds()).toBe(ids);
    expect([...ids]).toEqual(['a']);
    publish(store, upgradeState({ a: { phase: 'downloading', transfer: transfer(2) } }));
    expect(notified).toBe(2);
    store.publish(EMPTY_UPGRADE_SNAPSHOT, null);
    expect(store.view('a')).toBeNull();
    expect(store.runningIds().size).toBe(0);
  });
});

function render(state: UpgradeState): string {
  const store = createNodeUpgradeStore();
  publish(store, state);
  return renderToStaticMarkup(
    <NodeUpgradeContext value={store}>
      <NodeUpgradeTag nodeId="a" name="build-farm" />
      <NodeUpgradeMenu nodeId="a" name="build-farm" />
      <UpgradeAllButton />
    </NodeUpgradeContext>
  );
}

describe('卡片与工具栏的控件', () => {
  test('可更新是按钮，工具栏写台数', () => {
    const html = render(upgradeState());
    expect(html).toMatch(/<button[^>]*data-testid="devices-node-outdated-a"/);
    expect(html).toContain('data-testid="devices-node-actions-a"');
    expect(html).toMatch(/data-testid="devices-upgrade-all"[^>]*>.*\(2\)/);
  });

  test('进行中只有文字；安装阶段没有可做的事，不出菜单', () => {
    const html = render(upgradeState({ a: { phase: 'executing' } }, { anyRunning: true }));
    expect(html).toContain('data-testid="devices-node-upgrading-a"');
    expect(html).not.toContain('data-testid="devices-node-actions-a"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="devices-upgrade-all"/);
  });

  test('失败标签与批量进度', () => {
    const batch = { running: true, total: 3, completed: 1 };
    const html = render(upgradeState({ a: { phase: 'failed', error: 'x' } }, { batch }));
    expect(html).toContain('data-testid="devices-node-upgrade-failed-a"');
    expect(html).toContain('1/3');
  });

  test('没有可升级的机器时什么都不出', () => {
    expect(render(upgradeState({}, { latest: null, eligibleCount: () => 0 }))).toBe('');
  });
});

describe('无障碍', () => {
  test('按钮的名称写明是哪一台', () => {
    const html = render(upgradeState());
    expect(html).toContain('aria-label="build-farm devices.overview.outdated"');
    expect(html).toContain('aria-label="build-farm devices.menu.more"');
    expect(render(upgradeState({ a: { phase: 'failed', error: 'x' } }))).toContain(
      'aria-label="build-farm nodes.upgrade.failedTag"'
    );
  });

  test('只在阶段变化时换播报内容，百分比变化不换', () => {
    const say = (entry: Partial<NodeUpgradeEntry>) =>
      upgradeAnnouncements([row('a', { name: 'build-farm' })], upgradeState({ a: entry }), t);
    const downloading = say({ phase: 'downloading', transfer: transfer(1) });
    expect(downloading).toEqual([{ id: 'a', text: 'build-farm nodes.upgrade.stateDownloading' }]);
    expect(say({ phase: 'downloading', transfer: transfer(80) })).toEqual(downloading);
    const push = (transferredBytes: number) =>
      say({
        phase: 'downloading',
        transfer: { kind: 'push', transferredBytes, totalBytes: 100 },
      });
    expect(push(1)[0].text).toContain('build-farm nodes.upgrade.statePushing');
    expect(push(80)).toEqual(push(1));
    expect(say({ phase: 'restarting' })[0].text).toBe('build-farm nodes.upgrade.stateRestarting');
    expect(say({ phase: 'failed', error: 'x' })[0].text).toBe('build-farm nodes.upgrade.failedTag');
    expect(say({ phase: 'idle' })).toEqual([]);
  });
});

describe('NodeUpgradeGate', () => {
  const store = createNodeUpgradeStore();
  const gate = (over: Partial<MeshNodesState> = {}) =>
    NodeUpgradeGate({
      store,
      mesh: {
        mode: { mode: 'mesh' } as MeshNodesState['mode'],
        entryNodeId: 'entry-1',
        loadedAt: 1,
        ...over,
      },
    });

  test('入口身份或节点列表还只有本地缓存时不挂控制器', () => {
    expect(gate({ mode: null })).toBeNull();
    expect(gate({ loadedAt: null })).toBeNull();
    expect(gate({ entryNodeId: null })).toBeNull();
    expect(gate({ mode: { mode: 'none' } as MeshNodesState['mode'] })).toBeNull();
    expect(gate()).not.toBeNull();
  });

  test('换了入口就重建控制器', () => {
    expect(gate()?.key).toBe('entry-1');
    expect(gate({ entryNodeId: 'entry-2' })?.key).toBe('entry-2');
  });
});
