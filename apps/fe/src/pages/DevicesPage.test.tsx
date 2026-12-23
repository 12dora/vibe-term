// 设备管理页：standalone 单面板 vs mesh 按 node 分组（离线 / 未登录 / 已登录三态）。
// 无 DOM 测试环境，用 react-dom/server 静态渲染（与侧边栏聚合视图的测试同一套做法）。

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { AuthModeResponse, MeshNode } from '@vibeterm/api-client/auth/index';
import type { AppRuntime } from '@vibeterm/stores';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import type { ReactNode } from 'react';

installWindowStorage();

// 设备管理面板换成探针：本文件测的是**分组与分支**，面板自身由 packages/panels 覆盖；
// 真实面板要 QueryClient + runtime，而 `src/pages/FilePage.test.tsx` 用 mock.module 全局
// 替换过 `@tanstack/react-query`，真实渲染会被那份泄漏的 mock 打断。
mock.module('@vibeterm/panels/device-management', () => ({
  NodeOverviewCard: ({
    nodeContext,
    link,
    titleFromDevice,
    listenOpenAddDeviceEvent,
  }: {
    nodeContext: { name: string };
    link?: { label: string; rttMs: number | null } | null;
    titleFromDevice?: boolean;
    listenOpenAddDeviceEvent?: boolean;
  }) => (
    <span
      data-testid="node-overview-card"
      data-name={nodeContext.name}
      data-link={link ? `${link.label} ${link.rttMs}` : ''}
      data-title-from-device={String(titleFromDevice)}
      data-listen={String(listenOpenAddDeviceEvent)}
    />
  ),
  NodeCardFrame: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  NodeCardHeader: ({ nodeId, name, tone }: { nodeId: string; name: string; tone: string }) => (
    <span data-testid={`devices-node-header-${nodeId}`} data-tone={tone}>
      {name}
    </span>
  ),
  NodeCardNotice: ({
    children,
    action,
    tone: _tone,
    ...props
  }: { children: string; action?: ReactNode; tone?: string }) => (
    <div {...props}>
      {children}
      {action}
    </div>
  ),
  NodeCardSkeleton: () => <span data-testid="devices-loading" />,
  OfflineNodeMenu: ({ devices }: { devices: readonly { name: string }[] }) => (
    <span data-testid="offline-menu" data-devices={devices.map((d) => d.name).join(',')} />
  ),
  DeviceManagementPanel: () => <span data-testid="device-panel" />,
  DeviceManagementActions: ({ onAddDevice }: { onAddDevice?: () => void }) => (
    <span data-testid="device-actions" data-callback={String(Boolean(onAddDevice))} />
  ),
  DeviceCardSkeleton: () => <span data-testid="devices-loading" />,
}));

// 文件夹布局的数据层要 self runtime + QueryClient；本文件只关心「树把条目映射成什么」，
// 布局固定成空（根层全是隐式节点条目），数据层本身由 devices/*.test.tsx 覆盖。
mock.module('./devices/use-device-folders', () => ({
  useDeviceFolders: () => ({
    layout: { folders: [], placements: [] },
    isLoading: false,
    isError: false,
    pending: false,
    layoutBusy: false,
    submitLayout: () => undefined,
    moveNodeToRoot: () => undefined,
    createFolder: () => undefined,
    renameFolder: () => undefined,
    deleteFolder: () => undefined,
    resetLayout: () => undefined,
    refetch: () => undefined,
  }),
}));

const { renderToStaticMarkup } = await import('react-dom/server');
const { MemoryRouter } = await import('react-router');
const { RuntimeProvider } = await import('@vibeterm/stores/react');
const { resetMeshNodesStateForTest, setMeshNodesStateForTest } = await import('@/node/mesh-nodes');
const DevicesPageModule = await import('./DevicesPage');
const DevicesPage = DevicesPageModule.default;
const { PageActions, devicesBodyReady } = DevicesPageModule;
const { nodeDeviceGroupState, toNodeDeviceGroups } = await import('./devices/node-group-state');
const { OfflineNodeRow } = await import('./devices/node-card');
const { EMPTY_UPGRADE_SNAPSHOT, NodeUpgradeContext, createNodeUpgradeStore } = await import(
  './devices/node-upgrade-store'
);
const { missingPendingCount } = await import('./devices/pending-node-groups');
const { registerDevicesPageCommands, resetDevicesPageCommandsForTest } = await import(
  './devices/page-commands'
);
const {
  getAddDeviceTargets,
  registerAddDeviceTarget,
  resetAddDeviceTargetsForTest,
  sortAddDeviceTargets,
} = await import('./devices/add-device-targets');

const ENTRY_ID = '0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e';
const OFFLINE_ID = '0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c';
const SIGNED_OUT_ID = '0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d';
const REMOTE_ID = '0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f';

const MODE: AuthModeResponse = {
  mode: 'mesh',
  nodeId: ENTRY_ID,
  uid: 'user-1',
  username: 'alice',
  kdfParams: { salt: 'AAAAAAAAAAAAAAAAAAAAAA', memory_kib: 65536, iterations: 3, parallelism: 1 },
  passkeysForThisOrigin: false,
  passkeyAvailable: false,
  rootEpoch: 0,
};

function meshNode(overrides: Partial<MeshNode> & { id: string }): MeshNode {
  return {
    name: overrides.id,
    publicKey: 'AAAA',
    online: true,
    reach: 'lan',
    version: null,
    direct_capable: false,
    inventory: null,
    loggedIn: false,
    ...overrides,
  };
}

/**
 * 生产里 DevicesPage 永远在 NodeRuntimeBoundary 的 RuntimeProvider 内（页面顶层要读
 * 共享的 UI store）。这里补一个只带 ui 面的最小 runtime：静态渲染下真 zustand 只给
 * 建店时的初始 state，测试无法准备数据。
 */
function runtimeStub(): AppRuntime {
  const state = {
    deviceFolderExpanded: {} as Record<string, boolean>,
    setDeviceFolderExpanded: () => undefined,
  };
  const ui = <T,>(selector: (value: typeof state) => T): T => selector(state);
  return { nodeId: 'self', stores: { ui } } as unknown as AppRuntime;
}

function render(): string {
  return renderToStaticMarkup(
    <RuntimeProvider runtime={runtimeStub()}>
      <MemoryRouter>
        <DevicesPage />
      </MemoryRouter>
    </RuntimeProvider>
  );
}

type MeshStateOverrides = Parameters<typeof setMeshNodesStateForTest>[0];

/** 缺省是「列表已到齐」；成员还在同步的分支各自用 overrides 显式表达。 */
function renderMeshWith(nodes: MeshNode[], overrides: MeshStateOverrides = {}): string {
  setMeshNodesStateForTest({
    mode: MODE,
    modeLoaded: true,
    entryNodeId: ENTRY_ID,
    nodes,
    loadedAt: 1,
    pendingMembers: 0,
    pendingMemberIds: [],
    ...overrides,
  });
  return render();
}

beforeEach(() => {
  resetMeshNodesStateForTest();
  resetAddDeviceTargetsForTest();
  resetDevicesPageCommandsForTest();
  localStorage.clear();
});

function target(overrides: { runtimeNodeId: string; name: string; isSelf?: boolean }) {
  return {
    runtimeNodeId: overrides.runtimeNodeId,
    name: overrides.name,
    isSelf: overrides.isSelf ?? false,
    open: () => undefined,
  };
}

describe('toNodeDeviceGroups', () => {
  test('entry 自身排最前并恒为已登录，其余按名称排序', () => {
    const groups = toNodeDeviceGroups(
      [
        meshNode({ id: REMOTE_ID, name: 'studio' }),
        meshNode({ id: OFFLINE_ID, name: 'attic' }),
        meshNode({ id: ENTRY_ID, name: 'zulu', loggedIn: false }),
      ],
      ENTRY_ID
    );
    expect(groups.map((group) => group.runtimeNodeId)).toEqual(['self', OFFLINE_ID, REMOTE_ID]);
    expect(groups[0]).toMatchObject({ id: ENTRY_ID, isSelf: true, loggedIn: true });
  });

  test('entryNodeId 未知时没有 node 被当成 self', () => {
    const groups = toNodeDeviceGroups([meshNode({ id: REMOTE_ID })], null);
    expect(groups[0].isSelf).toBe(false);
    expect(groups[0].runtimeNodeId).toBe(REMOTE_ID);
  });

  test('网关点名的待同步成员打上 pending，本机永远不打', () => {
    const groups = toNodeDeviceGroups(
      [meshNode({ id: REMOTE_ID }), meshNode({ id: ENTRY_ID })],
      ENTRY_ID,
      new Set([REMOTE_ID, ENTRY_ID])
    );
    expect(groups.find((group) => group.isSelf)?.pending).toBe(false);
    expect(groups.find((group) => group.id === REMOTE_ID)?.pending).toBe(true);
  });

  test('paused 节点不进设备页分组，含 pending 占位', () => {
    const paused = {
      ...meshNode({ id: REMOTE_ID, name: 'studio' }),
      paused: true,
    } as MeshNode;
    const groups = toNodeDeviceGroups(
      [meshNode({ id: ENTRY_ID, name: 'entry' }), paused],
      ENTRY_ID,
      new Set([REMOTE_ID])
    );
    expect(groups.map((group) => group.id)).toEqual([ENTRY_ID]);
  });
});

describe('nodeDeviceGroupState', () => {
  const base = {
    id: REMOTE_ID,
    runtimeNodeId: REMOTE_ID,
    name: 'studio',
    isSelf: false,
    inventory: null,
    reach: null,
    rttMs: null,
    lastSeenAt: null,
  };

  test('离线优先于登录态', () => {
    expect(nodeDeviceGroupState({ ...base, online: false, loggedIn: true })).toBe('offline');
  });

  test('在线未登录 / 在线已登录', () => {
    expect(nodeDeviceGroupState({ ...base, online: true, loggedIn: false })).toBe('signedOut');
    expect(nodeDeviceGroupState({ ...base, online: true, loggedIn: true })).toBe('ready');
  });

  test('待同步且打不通才是 pending；链路已通时读到的是真实设备，不能被占位盖掉', () => {
    expect(nodeDeviceGroupState({ ...base, online: false, loggedIn: false, pending: true })).toBe(
      'pending'
    );
    expect(nodeDeviceGroupState({ ...base, online: true, loggedIn: true, pending: true })).toBe(
      'ready'
    );
  });
});

describe('missingPendingCount', () => {
  test('待同步成员已经在列表里：不另补占位', () => {
    expect(
      missingPendingCount({
        pendingMemberIds: [REMOTE_ID],
        listedIds: new Set([ENTRY_ID, REMOTE_ID]),
      })
    ).toBe(0);
  });

  test('待同步成员还不在列表里：按差集补', () => {
    expect(
      missingPendingCount({
        pendingMemberIds: [REMOTE_ID, OFFLINE_ID],
        listedIds: new Set([ENTRY_ID, REMOTE_ID]),
      })
    ).toBe(1);
  });

  test('旧网关不下发 id：按一组算', () => {
    expect(missingPendingCount({ pendingMemberIds: null, listedIds: new Set() })).toBe(1);
  });
});

describe('DevicesPage', () => {
  test('mode 未加载时只渲染 loading，不建任何运行时；loading 与就绪态共用同一个页面容器', () => {
    const html = render();
    expect(html).not.toContain('data-testid="device-panel"');
    expect(html).not.toContain('data-testid="devices-folders-view"');
    expect(html).toContain('animate-spin');
    expect(html).toContain('data-testid="devices-page-container"');

    setMeshNodesStateForTest({ mode: { ...MODE, mode: 'none' }, modeLoaded: true });
    const ready = render();
    const containerOf = (markup: string) => {
      const index = markup.indexOf('data-testid="devices-page-container"');
      return markup.slice(markup.lastIndexOf('<', index), markup.indexOf('>', index));
    };
    expect(containerOf(ready)).toBe(containerOf(html));
    expect(containerOf(ready)).toContain('max-w-6xl');
    expect(containerOf(ready)).toContain('xl:max-w-7xl');
    expect(containerOf(ready)).not.toContain('112rem');
  });

  test('mode 还没落地但本地有 mesh 缓存：直接照缓存画主体，不再转菊花', () => {
    // 冷启动第一帧（`hydrateMeshNodesFromCache` 的形态）：mode 未知，缓存说上次是 mesh
    setMeshNodesStateForTest({
      mode: null,
      modeLoaded: false,
      cachedMesh: true,
      stale: true,
      entryNodeId: ENTRY_ID,
      nodes: [meshNode({ id: ENTRY_ID, name: 'entry', loggedIn: true })],
      loadedAt: null,
    });
    const html = render();
    expect(html).not.toContain('animate-spin');
    expect(html).toContain('data-testid="devices-folders-view"');
    expect(html).toContain('data-testid="devices-node-group-self"');
  });

  test('standalone（mode:none）：一张以设备名作标题的卡片，没有工具栏与链路文案', () => {
    setMeshNodesStateForTest({ mode: { ...MODE, mode: 'none' }, modeLoaded: true });
    const html = render();
    expect(html).toContain('data-testid="devices-folders-view"');
    expect(html).toContain('data-testid="node-overview-card"');
    expect(html).toContain('data-listen="true"');
    expect(html).toContain('data-title-from-device="true"');
    expect(html).toContain('data-link=""');
    expect(html).not.toContain('data-testid="devices-toolbar"');
    // 默认是概览，不是可拖拽的整理列表
    expect(html).not.toContain('data-testid="device-panel"');
  });

  test('mesh 但节点列表还没回来：本机卡片照常渲染，缺的节点摆骨架而不是当成不存在', () => {
    const html = renderMeshWith([], {
      loadedAt: null,
      pendingMembers: null,
      pendingMemberIds: null,
    });
    expect(html).toContain('data-testid="node-overview-card"');
    expect(html).toContain('data-testid="devices-pending-nodes"');
    // 本机是「成员之一」而不是「唯一成员」：按 mesh 画
    expect(html).toContain('data-testid="devices-toolbar"');
  });

  test('待同步成员已经在列表里：那一行就地画占位，不再另补匿名分组（否则是重影）', () => {
    const html = renderMeshWith(
      [
        meshNode({ id: ENTRY_ID, name: 'entry' }),
        // cert-only 成员：名字还是 raw id、没有库存、也还打不通
        meshNode({ id: REMOTE_ID, name: REMOTE_ID, online: false, loggedIn: false }),
      ],
      { pendingMembers: 1, pendingMemberIds: [REMOTE_ID] }
    );
    expect(html).toContain(`data-testid="devices-node-group-${REMOTE_ID}"`);
    expect(html).toMatch(
      new RegExp(`data-testid="devices-node-group-${REMOTE_ID}"[^>]*data-state="pending"`)
    );
    // 就地占位（探针里的 NodeCardSkeleton），且不建运行时
    expect(html).toContain('data-testid="devices-loading"');
    expect(html).not.toContain(`data-testid="devices-node-panel-${REMOTE_ID}"`);
    expect(html).not.toContain('data-testid="devices-pending-nodes"');
  });

  test('旧网关不下发待同步 id：仍补一组匿名占位', () => {
    const html = renderMeshWith([meshNode({ id: ENTRY_ID, name: 'entry' })], {
      pendingMembers: 2,
      pendingMemberIds: null,
    });
    expect(html).toContain('data-testid="devices-pending-nodes"');
  });

  test('列表到齐且真的只有本机：不摆骨架，空态是合法结论', () => {
    const html = renderMeshWith([meshNode({ id: ENTRY_ID, name: 'entry' })]);
    expect(html).not.toContain('data-testid="devices-pending-nodes"');
    expect(html).not.toContain('data-state="pending"');
  });

  test('mesh：在线的是卡片（self 在前），离线的收到末尾各占一行', () => {
    const html = renderMeshWith([
      meshNode({ id: SIGNED_OUT_ID, name: 'studio' }),
      meshNode({
        id: OFFLINE_ID,
        name: 'attic',
        online: false,
        inventory: { devices: [{ id: 'd1', name: '书房' }] },
      }),
      meshNode({ id: ENTRY_ID, name: 'entry', version: '1.2.3' }),
      meshNode({ id: REMOTE_ID, name: 'tower', loggedIn: true, rttMs: 2, version: '1.2.0' }),
    ]);
    const at = (id: string) => html.indexOf(`data-testid="devices-node-group-${id}"`);
    expect(at('self')).toBeGreaterThan(-1);
    expect(at('self')).toBeLessThan(at(SIGNED_OUT_ID));
    expect(at(SIGNED_OUT_ID)).toBeLessThan(at(REMOTE_ID));
    expect(at(REMOTE_ID)).toBeLessThan(at(OFFLINE_ID));

    // self：保留全局事件（外壳右上角的 + 作用于 self）；远端关掉，链路各归各
    const self = html.slice(at('self'), at(SIGNED_OUT_ID));
    expect(self).toContain('data-testid="devices-node-panel-self"');
    expect(self).toContain('data-listen="true"');
    expect(self).toContain('data-link="nodes.badge.local null"');
    const remote = html.slice(at(REMOTE_ID), at(OFFLINE_ID));
    expect(remote).toContain('data-listen="false"');
    expect(remote).toContain('data-link="nodes.reach.lan 2"');

    // 离线：一行，不建运行时，也不给登录按钮；菜单里是最近一次已知的设备
    const offline = html.slice(at(OFFLINE_ID));
    expect(offline).toContain('data-state="offline"');
    expect(offline).toContain('data-devices="书房"');
    expect(html).not.toContain(`data-testid="devices-node-panel-${OFFLINE_ID}"`);
    expect(html).not.toContain(`data-testid="node-login-${OFFLINE_ID}"`);

    // 在线未登录：先静默登录（静态渲染里门闸恒为 pending），既不给登录按钮也不挂面板
    expect(html).toContain(`data-testid="devices-node-signing-in-${SIGNED_OUT_ID}"`);
    expect(html).toContain('data-tone="warn"');
    expect(html).not.toContain(`data-testid="node-login-${SIGNED_OUT_ID}"`);
    expect(html).not.toContain(`data-testid="devices-node-panel-${SIGNED_OUT_ID}"`);
  });

  test('搜索与筛选只在机器超过三台时出现', () => {
    const nodes = [ENTRY_ID, REMOTE_ID, OFFLINE_ID].map((id) => meshNode({ id, loggedIn: true }));
    expect(renderMeshWith(nodes)).toContain('data-testid="devices-summary"');
    expect(renderMeshWith(nodes)).not.toContain('data-testid="devices-search"');
    const html = renderMeshWith([...nodes, meshNode({ id: SIGNED_OUT_ID })]);
    expect(html).toContain('data-testid="devices-search"');
    expect(html).toContain('data-testid="devices-filter-offline"');
  });
});

describe('devicesBodyReady', () => {
  test('mode 已落地：一律照真实值画（standalone 也不再等）', () => {
    expect(devicesBodyReady({ loaded: true, meshEnabled: false })).toBe(true);
    expect(devicesBodyReady({ loaded: true, meshEnabled: true })).toBe(true);
  });

  test('mode 未落地但缓存说上次是 mesh：直接画（entry 与节点列表都在缓存里）', () => {
    expect(devicesBodyReady({ loaded: false, meshEnabled: true })).toBe(true);
  });

  test('真·冷启动（没有任何缓存）才保留加载态：连 entry 是谁都不知道', () => {
    expect(devicesBodyReady({ loaded: false, meshEnabled: false })).toBe(false);
  });
});

describe('add-device 目标注册表', () => {
  test('self 排最前，其余按名称排序', () => {
    const sorted = sortAddDeviceTargets([
      target({ runtimeNodeId: REMOTE_ID, name: 'studio' }),
      target({ runtimeNodeId: OFFLINE_ID, name: 'attic' }),
      target({ runtimeNodeId: 'self', name: 'zulu', isSelf: true }),
    ]);
    expect(sorted.map((entry) => entry.runtimeNodeId)).toEqual(['self', OFFLINE_ID, REMOTE_ID]);
  });

  test('登记与注销：注销函数只摘掉自己那一条', () => {
    const first = target({ runtimeNodeId: 'self', name: 'entry', isSelf: true });
    const second = target({ runtimeNodeId: REMOTE_ID, name: 'studio' });
    const unregisterFirst = registerAddDeviceTarget(first);
    registerAddDeviceTarget(second);
    expect(getAddDeviceTargets().map((entry) => entry.runtimeNodeId)).toEqual(['self', REMOTE_ID]);

    unregisterFirst();
    expect(getAddDeviceTargets().map((entry) => entry.runtimeNodeId)).toEqual([REMOTE_ID]);
    // 重复注销不再改动注册表
    unregisterFirst();
    expect(getAddDeviceTargets()).toHaveLength(1);
  });

  test('同一 node 重复登记只保留最后一次（面板重挂不重复出现）', () => {
    registerAddDeviceTarget(target({ runtimeNodeId: REMOTE_ID, name: 'old' }));
    registerAddDeviceTarget(target({ runtimeNodeId: REMOTE_ID, name: 'new' }));
    expect(getAddDeviceTargets()).toHaveLength(1);
    expect(getAddDeviceTargets()[0].name).toBe('new');
  });

  test('快照引用稳定：没有变动时 useSyncExternalStore 不会被判定为新值', () => {
    registerAddDeviceTarget(target({ runtimeNodeId: REMOTE_ID, name: 'studio' }));
    expect(getAddDeviceTargets()).toBe(getAddDeviceTargets());
  });
});

describe('PageActions（全页唯一的 +）', () => {
  test('没有登记目标时退回全局事件按钮（standalone 旧行为）', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <PageActions />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="device-actions"');
    expect(html).toContain('data-callback="false"');
    expect(html).not.toContain('data-testid="devices-add"');
    // 页面主体没挂载：「新建分组」不显示；「更多」自带弹窗，恒定可见
    expect(html).not.toContain('data-testid="devices-new-folder"');
    expect(html).toContain('data-testid="devices-more"');
  });

  test('页面主体登记命令后，顶栏出现「新建分组」，「更多」始终在最后', () => {
    registerDevicesPageCommands({
      newFolder: () => undefined,
      resetLayout: () => undefined,
      layoutBusy: false,
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <PageActions />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="devices-new-folder"');
    expect(html).toContain('data-testid="devices-more"');
    expect(html.indexOf('data-testid="devices-new-folder"')).toBeLessThan(
      html.indexOf('data-testid="devices-more"')
    );
    // 「恢复默认布局」进了下拉，弹层内容在无 DOM 环境不渲染（结构断言见 devices-actions-menu.test.tsx）
    expect(html).not.toContain('data-testid="devices-reset-layout"');
  });

  test('只有一个 ready node 时也是下拉菜单（「添加远程节点」始终可达）', () => {
    registerAddDeviceTarget(target({ runtimeNodeId: 'self', name: 'entry', isSelf: true }));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <PageActions />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="devices-add"');
    expect(html).not.toContain('data-testid="device-actions"');
  });

  test('多个 ready node 时同样是下拉菜单，触发器仍是 devices-add', () => {
    registerAddDeviceTarget(target({ runtimeNodeId: 'self', name: 'entry', isSelf: true }));
    registerAddDeviceTarget(target({ runtimeNodeId: REMOTE_ID, name: 'studio' }));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <PageActions />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="devices-add"');
    expect(html).not.toContain('data-testid="device-actions"');
  });
});

test('升级失败后仍离线的节点：离线那一行保留失败标签', () => {
  const [node] = toNodeDeviceGroups(
    [meshNode({ id: OFFLINE_ID, name: 'attic', online: false })],
    ENTRY_ID
  );
  const store = createNodeUpgradeStore();
  const html = () =>
    renderToStaticMarkup(
      <NodeUpgradeContext value={store}>
        <OfflineNodeRow node={node} mesh hidden={false} onReport={() => undefined} />
      </NodeUpgradeContext>
    );
  const tag = `data-testid="devices-node-upgrade-failed-${OFFLINE_ID}"`;
  expect(html()).not.toContain(tag);
  store.publish(
    {
      ...EMPTY_UPGRADE_SNAPSHOT,
      views: new Map([[OFFLINE_ID, { kind: 'failed', error: 'timeout', retryable: false }]]),
    },
    null
  );
  expect(html()).toContain('data-state="offline"');
  expect(html()).toContain(tag);
});
