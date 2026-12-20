// 设备行：种类展示（本地 / SSH / 远端节点上的设备）、连接开关的状态、离线样式（无重复离线徽标）、
// 以及收进更多菜单的「侧栏显示」checkbox 项（终端 / 文件）默认值、禁用态与无障碍语义。
// bun test 无 DOM，行主体用 react-dom/server 静态渲染断言 HTML；菜单内容走 portal，
// 通过无 hook 的 `DeviceCardMenuList` 配合真实 `useDeviceSidebarVisibility` 探针断言元素树。

import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Device, FileRootDto } from '@vibeterm/shared';
import { I18N_RESOURCES } from '@vibeterm/shared';
import { createAppRuntime, sidebarDeviceVisibilityKey } from '@vibeterm/stores';
import { RuntimeProvider } from '@vibeterm/stores/react';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from '@vibeterm/ui/dropdown-menu';
import i18next from 'i18next';
import { Children, type ReactElement, type ReactNode, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import type { DeviceConnectionAdapter, DeviceConnectionStatus } from '../device-connection';
import {
  DeviceCard,
  DeviceCardMenuList,
  type DeviceSidebarVisibilityState,
  useDeviceSidebarVisibility,
} from './device-card';
import { useDeviceCardActions } from './device-card-host';
import type { DeviceNodeContext } from './device-node-context';

installWindowStorage();

// 独立实例 + I18nextProvider：不碰 react-i18next 的全局默认实例，避免与其它测试文件互相污染。
const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

const LOCAL_DEVICE: Device = {
  id: 'dev-1',
  name: '书房',
  type: 'local',
  authMode: 'auto',
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const SSH_DEVICE: Device = {
  ...LOCAL_DEVICE,
  type: 'ssh',
  authMode: 'agent',
  host: '10.0.0.2',
  port: 2222,
  username: 'root',
};

const DEVICE_ROOT: FileRootDto = {
  id: 'root-1',
  deviceId: LOCAL_DEVICE.id,
  deviceName: LOCAL_DEVICE.name,
  deviceType: 'local',
  path: '/srv/data',
  name: 'data',
  enabled: true,
  sortOrder: 0,
};

const SELF_CONTEXT: DeviceNodeContext = { runtimeNodeId: 'self', name: '', isSelf: true };
const REMOTE_CONTEXT: DeviceNodeContext = { runtimeNodeId: 'n1', name: '书房节点', isSelf: false };

function stubConnection(status: DeviceConnectionStatus): DeviceConnectionAdapter {
  return {
    status: () => status,
    isConnected: () => status === 'connected',
    isIntentionallyDisconnected: () => status === 'disconnected',
    connect: () => undefined,
    disconnect: () => undefined,
    subscribe: () => () => undefined,
  };
}

let storageSeq = 0;

function renderCard(options: {
  device?: Device;
  nodeContext?: DeviceNodeContext;
  connection?: DeviceConnectionAdapter;
  offline?: boolean;
  roots?: FileRootDto[];
}): string {
  const nodeContext = options.nodeContext ?? SELF_CONTEXT;
  const deviceProp = options.device ?? LOCAL_DEVICE;
  // 每次一个独立的 persist key：共享的内存 localStorage 不会把用例之间的偏好串起来。
  const runtime = createAppRuntime({
    nodeId: nodeContext.runtimeNodeId,
    storagePrefix: `device-card-test-${storageSeq++}:`,
  });
  const queryClient = new QueryClient();
  // 文件根改由列表统一查一次后下发（见 device-grid），行只收一个布尔量
  const hasRoots = (options.roots ?? []).some((root) => root.deviceId === deviceProp.id);
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider runtime={runtime}>
            <DeviceCard
              device={deviceProp}
              nodeContext={nodeContext}
              connection={options.connection}
              offline={options.offline}
              hasRoots={hasRoots}
              onEdit={() => undefined}
              onDelete={() => undefined}
            />
          </RuntimeProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </MemoryRouter>
  );
  runtime.dispose();
  return html;
}

function SidebarStateProbe({
  nodeId,
  deviceId,
  hasRoots,
  out,
}: {
  nodeId: string;
  deviceId: string;
  hasRoots: boolean;
  out: { current?: DeviceSidebarVisibilityState };
}) {
  out.current = useDeviceSidebarVisibility(nodeId, deviceId, hasRoots);
  return null;
}

function buildMenuTree(
  options: {
    device?: Device;
    nodeContext?: DeviceNodeContext;
    offline?: boolean;
    roots?: FileRootDto[];
    filesUi?: boolean;
    onSidebarChange?: (checked: boolean) => void;
    onFilesChange?: (checked: boolean) => void;
  } = {}
) {
  const device = options.device ?? LOCAL_DEVICE;
  const nodeContext = options.nodeContext ?? SELF_CONTEXT;
  const hasRoots = (options.roots ?? []).some((root) => root.deviceId === device.id);
  const runtime = createAppRuntime({
    nodeId: nodeContext.runtimeNodeId,
    storagePrefix: `device-card-menu-test-${storageSeq++}:`,
  });
  const out: { current?: DeviceSidebarVisibilityState } = {};
  renderToStaticMarkup(
    <RuntimeProvider runtime={runtime}>
      <SidebarStateProbe
        nodeId={nodeContext.runtimeNodeId}
        deviceId={device.id}
        hasRoots={hasRoots}
        out={out}
      />
    </RuntimeProvider>
  );
  runtime.dispose();
  const baseSidebar = out.current as DeviceSidebarVisibilityState;
  const sidebar: DeviceSidebarVisibilityState = {
    ...baseSidebar,
    onSidebarVisibleChange: options.onSidebarChange ?? baseSidebar.onSidebarVisibleChange,
    onFilesVisibleChange: options.onFilesChange ?? baseSidebar.onFilesVisibleChange,
  };
  return DeviceCardMenuList({
    device,
    nodeId: nodeContext.runtimeNodeId,
    t: i18n.t.bind(i18n),
    offline: options.offline ?? false,
    testPending: false,
    hasRoots,
    sidebar,
    onEdit: () => undefined,
    onTest: () => undefined,
    onOpenFiles: options.filesUi === false ? undefined : () => undefined,
    onDelete: () => undefined,
  }) as ReactElement;
}

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function walkElements(node: ReactNode, out: AnyElement[] = []): AnyElement[] {
  if (!isValidElement(node)) return out;
  const element = node as AnyElement;
  out.push(element);
  for (const child of Children.toArray(element.props.children)) {
    walkElements(child, out);
  }
  return out;
}

function ancestorsOf(node: ReactNode, needle: unknown, path: unknown[] = []): unknown[][] {
  if (!isValidElement(node)) return [];
  const element = node as AnyElement;
  const found: unknown[][] = element.type === needle ? [path] : [];
  const next = [...path, element.type];
  for (const child of Children.toArray(element.props.children)) {
    found.push(...ancestorsOf(child, needle, next));
  }
  return found;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!isValidElement(node)) return '';
  return Children.toArray((node as AnyElement).props.children)
    .map(textContent)
    .join('');
}

function menuElementByTestId(tree: ReactElement, testId: string): AnyElement | undefined {
  return walkElements(tree).find((el) => el.props['data-testid'] === testId);
}

interface ActionsPass {
  onEdit: () => void;
  onDelete: () => void;
  editing: boolean;
}

/**
 * 宿主自身状态变化引起的重渲染。仓库没有 DOM 测试环境，这里用「渲染期 setState」让
 * react-dom/server 就地重渲染同一个组件（hook 记忆保留），等价于宿主打开编辑对话框那一次重渲染。
 */
function ActionsProbe({ device, passes }: { device: Device; passes: ActionsPass[] }) {
  const { onEdit, onDelete, editing } = useDeviceCardActions(device);
  passes.push({ onEdit, onDelete, editing });
  if (!editing) onEdit();
  return null;
}

/** 记忆化只有在 props 身份稳定时才会真的 bail out，回调别被顺手改回内联箭头函数 */
test('宿主开关对话框重渲染后，交给行的回调身份不变', () => {
  const passes: ActionsPass[] = [];
  renderToStaticMarkup(<ActionsProbe device={LOCAL_DEVICE} passes={passes} />);

  expect(passes.map((pass) => pass.editing)).toEqual([false, true]);
  expect(passes[1]?.onEdit).toBe(passes[0]?.onEdit);
  expect(passes[1]?.onDelete).toBe(passes[0]?.onDelete);
});

function occurrences(html: string, text: string): number {
  return html.split(text).length - 1;
}

/** 含某段属性的那个标签（tooltip 触发器没有 testid，只能按 data-slot 找） */
function tagWith(html: string, marker: string): string | null {
  const index = html.indexOf(marker);
  if (index === -1) return null;
  return html.slice(html.lastIndexOf('<', index), html.indexOf('>', index) + 1);
}

function tagOf(html: string, testId: string): string | null {
  const marker = `data-testid="${testId}"`;
  const index = html.indexOf(marker);
  if (index === -1) return null;
  return html.slice(html.lastIndexOf('<', index), html.indexOf('>', index) + 1);
}

describe('DeviceCard 的设备种类展示', () => {
  test('本地设备的种类只出现一次，且不渲染副标题', () => {
    const html = renderCard({});
    expect(occurrences(html, '本地设备')).toBe(1);
    expect(html).toContain('data-device-kind="local"');
    expect(html).not.toContain('root@');
    expect(html).not.toContain('-@-');
  });

  test('SSH 设备显示 user@host:port，种类 pill 说 SSH 设备', () => {
    const html = renderCard({ device: SSH_DEVICE });
    expect(html).toContain('root@10.0.0.2:2222');
    expect(occurrences(html, 'SSH 设备')).toBe(1);
    expect(html).toContain('data-device-kind="ssh"');
  });

  test('远端节点上的本机设备说「远程本地设备」，并带远端角标', () => {
    const html = renderCard({ nodeContext: REMOTE_CONTEXT });
    expect(html).toContain('远程本地设备');
    expect(html).not.toContain('书房节点');
    expect(html).toContain('data-device-kind="nodeLocal"');
    expect(html).toContain('data-testid="device-card-remote-dev-1"');
  });

  test('远端节点上的 SSH 设备说「远程 SSH 设备」', () => {
    const html = renderCard({ device: SSH_DEVICE, nodeContext: REMOTE_CONTEXT });
    expect(html).toContain('远程 SSH 设备');
    expect(html).toContain('data-device-kind="nodeSsh"');
  });

  test('本机上下文不渲染远端角标', () => {
    expect(renderCard({})).not.toContain('data-testid="device-card-remote-dev-1"');
  });
});

describe('DeviceCard 全宽行布局与宽度分配', () => {
  test('行容器启用 @container 且桌面端使用固定列宽对齐', () => {
    const html = renderCard({ connection: stubConnection('connected') });
    const row = tagOf(html, 'device-card');
    expect(row).toContain('@container');
    expect(row).toContain('w-full');
    expect(html).toContain('@[44rem]:grid-cols-');
    expect(html).toContain('@[44rem]:contents');
  });

  test('设备名可点击跳转且截断保留 title，SSH 目标截断后挂 tooltip', () => {
    const html = renderCard({ device: SSH_DEVICE });
    const targetTag = tagWith(html, 'data-slot="tooltip-trigger"');
    expect(targetTag).toContain('truncate');
    expect(targetTag?.startsWith('<div')).toBe(true);
    expect(html).toContain('href="/devices/dev-1"');
    expect(html).toContain('title="书房"');
    expect(html).toContain('title="root@10.0.0.2:2222"');
  });

  test('连接开关贴内容宽度，右侧不再留固定空白', () => {
    const tag = tagOf(
      renderCard({ connection: stubConnection('connected') }),
      'device-card-connect-dev-1'
    );
    expect(tag).not.toContain('min-w-[5.5rem]');
    expect(tag).not.toContain('justify-start');
    expect(tag).toContain('justify-center');
  });

  test('侧栏开关不再内联在行面上，行面保留核心选择器', () => {
    const html = renderCard({ roots: [DEVICE_ROOT] });
    expect(html).toContain('data-testid="device-card"');
    expect(html).toContain('data-testid="device-card-open-dev-1"');
    expect(html).toContain('data-testid="device-card-actions-dev-1"');
    expect(html).not.toContain('data-testid="device-card-sidebar-group-dev-1"');
    expect(html).not.toContain('data-testid="device-card-sidebar-dev-1"');
    expect(html).not.toContain('data-testid="device-card-sidebar-files-dev-1"');
  });
});

describe('DeviceCard 的连接开关', () => {
  test('未注入 connection 时只有「打开」入口', () => {
    const html = renderCard({});
    expect(html).not.toContain('data-testid="device-card-connect-dev-1"');
    const openTag = tagOf(html, 'device-card-open-dev-1');
    expect(openTag).toContain('href="/devices/dev-1"');
    expect(html).toContain('打开');
  });

  test('已连接显示「断开」', () => {
    const html = renderCard({ connection: stubConnection('connected') });
    const tag = tagOf(html, 'device-card-connect-dev-1');
    expect(tag).toContain('data-state="connected"');
    expect(tag).toContain('data-action="disconnect"');
    expect(html).toContain('断开');
  });

  test('已断开显示「连接」', () => {
    const html = renderCard({ connection: stubConnection('disconnected') });
    const tag = tagOf(html, 'device-card-connect-dev-1');
    expect(tag).toContain('data-state="disconnected"');
    expect(tag).toContain('data-action="connect"');
  });

  test('出错也显示「连接」，可以直接重连', () => {
    const tag = tagOf(
      renderCard({ connection: stubConnection('error') }),
      'device-card-connect-dev-1'
    );
    expect(tag).toContain('data-state="error"');
    expect(tag).toContain('data-action="connect"');
  });

  test('连接中禁用按钮', () => {
    const html = renderCard({ connection: stubConnection('connecting') });
    const tag = tagOf(html, 'device-card-connect-dev-1');
    expect(tag).toContain('data-action="pending"');
    expect(tag).toContain('disabled');
    expect(html).toContain('连接中...');
  });

  test('重连中与连接中同样禁用', () => {
    const tag = tagOf(
      renderCard({ connection: stubConnection('reconnecting') }),
      'device-card-connect-dev-1'
    );
    expect(tag).toContain('data-state="reconnecting"');
    expect(tag).toContain('data-action="pending"');
  });

  test('断开中：禁用并显示「断开中...」，不闪回「连接」', () => {
    const html = renderCard({ connection: stubConnection('disconnecting') });
    const tag = tagOf(html, 'device-card-connect-dev-1');
    expect(tag).toContain('data-state="disconnecting"');
    expect(tag).toContain('data-action="pending"');
    expect(tag).toContain('disabled');
    expect(html).toContain('断开中...');
  });

  test('有 connection 时「打开」仍在，只是变成图标按钮', () => {
    const html = renderCard({ connection: stubConnection('connected') });
    expect(tagOf(html, 'device-card-open-dev-1')).toContain('href="/devices/dev-1"');
  });
});

describe('DeviceCard 的离线态', () => {
  test('节点离线：保留虚线灰显样式、不再渲染重复的每行离线徽标，连接开关仍可点', () => {
    const html = renderCard({
      nodeContext: REMOTE_CONTEXT,
      connection: stubConnection('connecting'),
      offline: true,
    });
    const row = tagOf(html, 'device-card');
    expect(row).toContain('data-offline="true"');
    expect(row).toContain('border-dashed');
    expect(row).toContain('opacity-75');
    expect(html).not.toContain('data-testid="device-card-offline-dev-1"');
    expect(html).not.toContain('节点离线');
    const toggle = tagOf(html, 'device-card-connect-dev-1');
    expect(toggle).toContain('data-state="disconnected"');
    expect(toggle).toContain('data-action="connect"');
    expect(toggle).not.toContain('disabled=""');
  });

  test('在线时不带离线标记与虚线边框', () => {
    const html = renderCard({ connection: stubConnection('connected') });
    const row = tagOf(html, 'device-card');
    expect(row).not.toContain('data-offline');
    expect(row).not.toContain('border-dashed');
  });
});

describe('DeviceCardMenuList 更多菜单与侧栏可见性复选项', () => {
  test('「侧栏显示」小标题包在 DropdownMenuGroup 内，含终端 / 文件两个复选项', () => {
    const tree = buildMenuTree({ roots: [DEVICE_ROOT] });
    const labelPaths = ancestorsOf(tree, DropdownMenuLabel);
    expect(labelPaths).toHaveLength(1);
    expect(labelPaths[0]).toContain(DropdownMenuGroup);

    const group = menuElementByTestId(tree, 'device-card-sidebar-group-dev-1');
    expect(group?.type).toBe(DropdownMenuGroup);
    expect(textContent(group)).toContain('侧栏显示');

    const terminal = menuElementByTestId(tree, 'device-card-sidebar-dev-1');
    const files = menuElementByTestId(tree, 'device-card-sidebar-files-dev-1');
    expect(terminal?.type).toBe(DropdownMenuCheckboxItem);
    expect(files?.type).toBe(DropdownMenuCheckboxItem);
    expect(terminal?.props.title).toBe('在侧栏的终端页显示该设备');
    expect(files?.props.title).toBe('在侧栏的文件页显示该设备的目录');
    expect(terminal?.props['aria-describedby']).toBe('device-card-sidebar-hint-self-dev-1');
    expect(files?.props['aria-describedby']).toBe('device-card-sidebar-files-hint-self-dev-1');
  });

  test('保留编辑、测试（仅 SSH）、文件、删除入口', () => {
    const localTree = buildMenuTree({ device: LOCAL_DEVICE });
    expect(menuElementByTestId(localTree, 'device-card-edit-dev-1')?.type).toBe(DropdownMenuItem);
    expect(menuElementByTestId(localTree, 'device-card-test-dev-1')).toBeUndefined();
    expect(menuElementByTestId(localTree, 'device-card-files-dev-1')?.type).toBe(DropdownMenuItem);
    expect(menuElementByTestId(localTree, 'device-card-delete-dev-1')?.type).toBe(DropdownMenuItem);

    const sshTree = buildMenuTree({ device: SSH_DEVICE });
    expect(menuElementByTestId(sshTree, 'device-card-test-dev-1')?.type).toBe(DropdownMenuItem);
  });

  test('终端复选项：self 的设备默认勾选，远端 node 的设备默认不勾选', () => {
    const selfItem = menuElementByTestId(buildMenuTree({}), 'device-card-sidebar-dev-1');
    expect(selfItem?.props.checked).toBe(true);

    const remoteItem = menuElementByTestId(
      buildMenuTree({ nodeContext: REMOTE_CONTEXT }),
      'device-card-sidebar-dev-1'
    );
    expect(remoteItem?.props.checked).toBe(false);
  });

  test('文件复选项：self 配过目录默认勾选；远端配过目录默认不勾选但可用', () => {
    const selfFiles = menuElementByTestId(
      buildMenuTree({ roots: [DEVICE_ROOT] }),
      'device-card-sidebar-files-dev-1'
    );
    expect(selfFiles?.props.checked).toBe(true);
    expect(selfFiles?.props.disabled).toBe(false);

    const remoteFiles = menuElementByTestId(
      buildMenuTree({ nodeContext: REMOTE_CONTEXT, roots: [DEVICE_ROOT] }),
      'device-card-sidebar-files-dev-1'
    );
    expect(remoteFiles?.props.checked).toBe(false);
    expect(remoteFiles?.props.disabled).toBe(false);
  });

  test('文件复选项：没配过目录或仅有其它设备目录时禁用并附带原因说明', () => {
    const emptyFiles = menuElementByTestId(
      buildMenuTree({ roots: [] }),
      'device-card-sidebar-files-dev-1'
    );
    expect(emptyFiles?.props.disabled).toBe(true);
    expect(emptyFiles?.props.checked).toBe(false);
    expect(emptyFiles?.props.title).toBe('尚未为该设备配置目录');
    expect(textContent(emptyFiles)).toContain('尚未为该设备配置目录');

    const otherDeviceFiles = menuElementByTestId(
      buildMenuTree({ roots: [{ ...DEVICE_ROOT, deviceId: 'other-device' }] }),
      'device-card-sidebar-files-dev-1'
    );
    expect(otherDeviceFiles?.props.disabled).toBe(true);
  });

  test('文件 UI 关闭时不显示文件入口与文件侧栏复选项', () => {
    const tree = buildMenuTree({ filesUi: false, roots: [DEVICE_ROOT] });
    expect(menuElementByTestId(tree, 'device-card-files-dev-1')).toBeUndefined();
    expect(menuElementByTestId(tree, 'device-card-sidebar-files-dev-1')).toBeUndefined();
    expect(menuElementByTestId(tree, 'device-card-sidebar-dev-1')?.type).toBe(
      DropdownMenuCheckboxItem
    );
  });

  test('节点离线时禁用远端动作，但侧栏可见性复选项沿用本地缓存仍可切换', () => {
    const tree = buildMenuTree({
      device: SSH_DEVICE,
      nodeContext: REMOTE_CONTEXT,
      offline: true,
      roots: [DEVICE_ROOT],
    });
    expect(menuElementByTestId(tree, 'device-card-edit-dev-1')?.props.disabled).toBe(true);
    expect(menuElementByTestId(tree, 'device-card-test-dev-1')?.props.disabled).toBe(true);
    expect(menuElementByTestId(tree, 'device-card-files-dev-1')?.props.disabled).toBe(true);
    expect(menuElementByTestId(tree, 'device-card-delete-dev-1')?.props.disabled).toBe(true);

    const terminal = menuElementByTestId(tree, 'device-card-sidebar-dev-1');
    const files = menuElementByTestId(tree, 'device-card-sidebar-files-dev-1');
    expect(terminal?.props.disabled).toBeUndefined();
    expect(files?.props.disabled).toBe(false);
    expect(files?.props.checked).toBe(false);
  });

  test('勾选变化触发对应回调', () => {
    const sidebarCalls: boolean[] = [];
    const filesCalls: boolean[] = [];
    const tree = buildMenuTree({
      roots: [DEVICE_ROOT],
      onSidebarChange: (checked) => sidebarCalls.push(checked),
      onFilesChange: (checked) => filesCalls.push(checked),
    });
    const terminal = menuElementByTestId(tree, 'device-card-sidebar-dev-1');
    const files = menuElementByTestId(tree, 'device-card-sidebar-files-dev-1');
    (terminal?.props.onCheckedChange as (value: boolean) => void)(false);
    (files?.props.onCheckedChange as (value: boolean) => void)(false);
    expect(sidebarCalls).toEqual([false]);
    expect(filesCalls).toEqual([false]);
  });

  test('开关键名按 node 归属复合，不同 node 的同名 device id 互不覆盖', () => {
    expect(sidebarDeviceVisibilityKey('self', LOCAL_DEVICE.id)).not.toBe(
      sidebarDeviceVisibilityKey('n1', LOCAL_DEVICE.id)
    );
  });
});
