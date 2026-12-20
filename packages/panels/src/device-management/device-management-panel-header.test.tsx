// 节点头部融合（单设备同行 / 多设备折叠 / 空态加载错误态保留头部）、
// 整理模式拖拽把手开关、以及移除冗余 devices-offline-hint 的渲染测试。

import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { devicesQueryKey } from '@vibeterm/api-client';
import type { Device } from '@vibeterm/shared';
import { I18N_RESOURCES } from '@vibeterm/shared';
import { createAppRuntime } from '@vibeterm/stores';
import { RuntimeProvider } from '@vibeterm/stores/react';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import i18next from 'i18next';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import { DeviceManagementPanel, nodeCollapseKey } from './device-management-panel';
import type { DeviceNodeContext } from './device-node-context';

installWindowStorage();

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

const DEVICE_A: Device = {
  id: 'dev-1',
  name: '书房',
  type: 'local',
  authMode: 'auto',
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const DEVICE_B: Device = { ...DEVICE_A, id: 'dev-2', name: '客厅', sortOrder: 1 };

const NODE_CTX: DeviceNodeContext = {
  runtimeNodeId: 'node-alpha',
  name: 'Alpha',
  isSelf: false,
};

let storageSeq = 0;

function renderPanel(
  options: {
    devices?: Device[];
    placeholderDevices?: Device[];
    offline?: boolean;
    nodeContext?: DeviceNodeContext;
    nodeHeader?: ReactNode;
    organizing?: boolean;
    expanded?: Record<string, boolean>;
  } = {}
): string {
  const queryClient = new QueryClient();
  if (options.placeholderDevices) {
    queryClient.setQueryDefaults(devicesQueryKey, {
      placeholderData: { devices: options.placeholderDevices },
    });
  }
  if (options.devices) {
    queryClient.setQueryData(devicesQueryKey, { devices: options.devices });
  }
  const runtime = createAppRuntime({
    nodeId: options.nodeContext?.runtimeNodeId ?? 'self',
    storagePrefix: `device-panel-header-test-${storageSeq++}:`,
  });
  // 服务端渲染从 Zustand 的初始快照取值。
  if (options.expanded) {
    Object.assign(runtime.stores.ui.getInitialState(), { deviceFolderExpanded: options.expanded });
  }
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider runtime={runtime}>
            <DeviceManagementPanel
              nodeContext={options.nodeContext}
              nodeHeader={options.nodeHeader}
              offline={options.offline}
              organizing={options.organizing}
            />
          </RuntimeProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </MemoryRouter>
  );
  runtime.dispose();
  return html;
}

async function renderFailedPanel(nodeHeader: ReactNode): Promise<string> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  await queryClient.prefetchQuery({
    queryKey: devicesQueryKey,
    queryFn: () => Promise.reject(new Error('boom')),
    retry: false,
  });
  const runtime = createAppRuntime({
    nodeId: NODE_CTX.runtimeNodeId,
    storagePrefix: `device-panel-header-err-${storageSeq++}:`,
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider runtime={runtime}>
            <DeviceManagementPanel nodeContext={NODE_CTX} nodeHeader={nodeHeader} />
          </RuntimeProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </MemoryRouter>
  );
  runtime.dispose();
  return html;
}

function tagOf(html: string, testId: string): string | null {
  const marker = `data-testid="${testId}"`;
  const index = html.indexOf(marker);
  if (index === -1) return null;
  return html.slice(html.lastIndexOf('<', index), html.indexOf('>', index) + 1);
}

const HEADER = <span data-testid="test-node-header">Alpha Node</span>;

describe('DeviceManagementPanel 节点头部与折叠行为', () => {
  test('有头部且恰好一台就绪设备时合并为同一紧凑横行，无折叠按钮且头部限宽', () => {
    const html = renderPanel({
      devices: [DEVICE_A],
      nodeContext: NODE_CTX,
      nodeHeader: HEADER,
    });
    expect(html).toContain('data-testid="devices-node-single-row-node-alpha"');
    expect(html).toContain('data-testid="test-node-header"');
    expect(html).toContain('data-testid="devices-grid"');
    expect(html).toContain('data-testid="device-card-slot-dev-1"');
    expect(html).not.toContain('data-testid="devices-node-toggle-node-alpha"');
    expect(tagOf(html, 'devices-node-header-slot-node-alpha')).toContain('md:max-w-[32%]');
  });

  test('单设备离线带头部同样合并为一行，且不再渲染冗余 devices-offline-hint', () => {
    const html = renderPanel({
      devices: [DEVICE_A],
      offline: true,
      nodeContext: NODE_CTX,
      nodeHeader: HEADER,
    });
    expect(html).toContain('data-testid="devices-node-single-row-node-alpha"');
    expect(html).toContain('data-testid="test-node-header"');
    expect(html).not.toContain('data-testid="devices-offline-hint"');
  });

  test('多设备带头部默认展开，展示可访问折叠按钮并持久化在 node:<runtimeNodeId>', () => {
    const html = renderPanel({
      devices: [DEVICE_A, DEVICE_B],
      nodeContext: NODE_CTX,
      nodeHeader: HEADER,
    });
    expect(html).not.toContain('data-testid="devices-node-single-row-node-alpha"');
    expect(html).toContain('data-testid="test-node-header"');
    expect(html).toContain('data-testid="devices-grid"');
    const toggle = tagOf(html, 'devices-node-toggle-node-alpha');
    expect(toggle).toContain('aria-expanded="true"');
    expect(toggle).toContain('aria-label="收起"');
  });

  test('通过 useUIStore 将 node:<runtimeNodeId> 设为折叠时隐藏设备列表但保留面板与头部', () => {
    const html = renderPanel({
      devices: [DEVICE_A, DEVICE_B],
      nodeContext: NODE_CTX,
      nodeHeader: HEADER,
      expanded: { [nodeCollapseKey('node-alpha')]: false },
    });
    expect(html).toContain('data-testid="devices-page"');
    expect(html).toContain('data-testid="test-node-header"');
    expect(html).toContain('data-testid="devices-grid"');
    expect(html).toMatch(/<div hidden=""[^>]*><div[^>]*data-testid="devices-grid"/);
    expect(html).toContain('data-testid="device-card-slot-dev-1"');
    const toggle = tagOf(html, 'devices-node-toggle-node-alpha');
    expect(toggle).toContain('aria-expanded="false"');
    expect(toggle).toContain('aria-label="展开"');
  });

  test('空态、离线空态、加载态与错误态均保留节点头部且不出现折叠按钮', async () => {
    const loadingHtml = renderPanel({ nodeContext: NODE_CTX, nodeHeader: HEADER });
    expect(loadingHtml).toContain('data-testid="test-node-header"');
    expect(loadingHtml).toContain('data-testid="devices-loading"');
    expect(loadingHtml).not.toContain('data-testid="devices-node-toggle-node-alpha"');

    const emptyHtml = renderPanel({ devices: [], nodeContext: NODE_CTX, nodeHeader: HEADER });
    expect(emptyHtml).toContain('data-testid="test-node-header"');
    expect(emptyHtml).toContain('data-testid="devices-add-empty"');
    expect(emptyHtml).not.toContain('data-testid="devices-node-toggle-node-alpha"');

    const offlineEmptyHtml = renderPanel({
      devices: [],
      offline: true,
      nodeContext: NODE_CTX,
      nodeHeader: HEADER,
    });
    expect(offlineEmptyHtml).toContain('data-testid="test-node-header"');
    expect(offlineEmptyHtml).toContain('data-testid="devices-offline-empty"');

    const errorHtml = await renderFailedPanel(HEADER);
    expect(errorHtml).toContain('data-testid="test-node-header"');
    expect(errorHtml).toContain('data-testid="devices-load-error"');
    expect(errorHtml).not.toContain('data-testid="devices-node-toggle-node-alpha"');
  });

  test('无 nodeHeader 时保持 standalone 渲染，且不渲染 devices-offline-hint', () => {
    const html = renderPanel({ devices: [DEVICE_A, DEVICE_B], offline: true });
    expect(html).toContain('data-testid="devices-grid"');
    expect(html).not.toContain('data-testid="devices-node-header-slot-self"');
    expect(html).not.toContain('data-testid="devices-node-single-row-self"');
    expect(html).not.toContain('data-testid="devices-node-toggle-self"');
    expect(html).not.toContain('data-testid="devices-offline-hint"');
  });
});

describe('DeviceGrid 整理模式下的拖拽把手', () => {
  test('默认（非整理模式）不展示设备拖拽把手', () => {
    const html = renderPanel({ devices: [DEVICE_A, DEVICE_B] });
    expect(html).toContain('data-testid="devices-grid"');
    expect(html).not.toContain('data-testid="device-card-handle-dev-1"');
    expect(html).not.toContain('data-testid="device-card-handle-dev-2"');
  });

  test('整理模式且可排序时展示设备拖拽把手', () => {
    const html = renderPanel({ devices: [DEVICE_A, DEVICE_B], organizing: true });
    expect(html).toContain('data-testid="device-card-handle-dev-1"');
    expect(html).toContain('data-testid="device-card-handle-dev-2"');
  });

  test('整理模式仍遵守 reorderDisabled：离线、占位快照与单设备均不给把手', () => {
    const offlineHtml = renderPanel({
      devices: [DEVICE_A, DEVICE_B],
      offline: true,
      organizing: true,
    });
    expect(offlineHtml).not.toContain('data-testid="device-card-handle-dev-1"');

    const placeholderHtml = renderPanel({
      placeholderDevices: [DEVICE_A, DEVICE_B],
      organizing: true,
    });
    expect(placeholderHtml).not.toContain('data-testid="device-card-handle-dev-1"');

    const singleHtml = renderPanel({ devices: [DEVICE_A], organizing: true });
    expect(singleHtml).not.toContain('data-testid="device-card-handle-dev-1"');
  });
});
