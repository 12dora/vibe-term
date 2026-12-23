// 概览卡片的静态渲染：三行结构、主设备与其余设备的归属、旧节点与未知窗口的退化。

import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { devicesQueryKey } from '@vibeterm/api-client';
import type { Device, SystemOverview, SystemOverviewWindow } from '@vibeterm/shared';
import { I18N_RESOURCES } from '@vibeterm/shared';
import { createAppRuntime } from '@vibeterm/stores';
import { RuntimeProvider } from '@vibeterm/stores/react';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import i18next from 'i18next';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import type { DeviceConnectionAdapter } from '../device-connection';
import { DevicePopoverRow } from './node-device-chips';
import { NodeOverviewCard, type NodeOverviewCardProps } from './node-overview-card';
import { fetchSystemOverview, systemOverviewQueryKey } from './use-system-overview';

installWindowStorage();

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

const LOCAL: Device = {
  id: 'local-1',
  name: 'office',
  type: 'local',
  authMode: 'auto',
  sortOrder: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const SSH: Device = { ...LOCAL, id: 'ssh-1', name: 'db-replica', type: 'ssh', sortOrder: 0 };

const CONNECTION: DeviceConnectionAdapter = {
  status: () => 'disconnected',
  isConnected: () => false,
  isIntentionallyDisconnected: () => false,
  connect: () => undefined,
  disconnect: () => undefined,
  subscribe: () => () => undefined,
};

function windowOf(index: number): SystemOverviewWindow {
  return {
    id: `@${index}`,
    index,
    name: `win-${index}`,
    customName: null,
    title: null,
    active: index === 2,
    paneCount: 1,
    activePaneId: `%${index}`,
    command: 'bun',
    path: '/home/alice/shop',
  };
}

function overviewOf(windows: SystemOverviewWindow[] | null): SystemOverview {
  return {
    os: 'linux',
    arch: 'x64',
    uptimeSec: 86400,
    cpu: { count: 4, usagePercent: 91.6 },
    mem: { totalBytes: 100, usedBytes: 40 },
    disk: null,
    devices: [{ deviceId: LOCAL.id, windows }],
  };
}

let seq = 0;

/** `overview` 缺省 = 第一份回答还没到；null = 旧节点（404）。 */
function render(
  devices: Device[],
  overview?: SystemOverview | null,
  props?: Partial<NodeOverviewCardProps>
): string {
  return renderNode(
    devices,
    overview,
    <NodeOverviewCard
      nodeContext={{ runtimeNodeId: 'n1', name: 'build-farm', isSelf: false }}
      connection={CONNECTION}
      link={{ label: '局域网', rttMs: 2 }}
      onDeviceSummary={() => undefined}
      {...props}
    />
  );
}

function renderNode(
  devices: Device[],
  overview: SystemOverview | null | undefined,
  children: ReactNode
): string {
  const queryClient = new QueryClient();
  queryClient.setQueryData(devicesQueryKey, { devices });
  if (overview !== undefined) queryClient.setQueryData(systemOverviewQueryKey, overview);
  const runtime = createAppRuntime({ nodeId: 'self', storagePrefix: `node-card-test-${seq++}:` });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <RuntimeProvider runtime={runtime}>{children}</RuntimeProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </MemoryRouter>
  );
  runtime.dispose();
  return html;
}

describe('NodeOverviewCard', () => {
  test('标题是节点名并链接到主设备；负载高时变色，测不出的写破折号', () => {
    const html = render([LOCAL], overviewOf([]));
    expect(html).toContain('data-testid="device-card" data-device-id="local-1"');
    expect(html).toMatch(/data-testid="device-card-open-local-1"[^>]*href="\/devices\/local-1"/);
    expect(html).toContain('build-farm');
    expect(html).toContain('title="局域网 2 ms"');
    expect(html).toContain('text-warning">92%');
    expect(html).toContain('40%');
    expect(html).toContain('—');
    expect(html).toContain('没有打开的窗口');
  });

  test('窗口最多三个标签，当前窗口在前，其余进「+N」；进程与路径只在提示里', () => {
    const html = render([LOCAL], overviewOf([0, 1, 2, 3, 4].map(windowOf)));
    const at = (id: string) => html.indexOf(`device-window-chip-local-1-${id}"`);
    expect(at('@2')).toBeGreaterThan(-1);
    expect(at('@2')).toBeLessThan(at('@0'));
    expect(at('@3')).toBe(-1);
    expect(html).toContain('data-testid="device-windows-more-local-1"');
    expect(html).toContain('>+2<');
    expect(html).toContain('href="/devices/local-1/windows/@2/panes/');
    expect(html).toContain('title="win-2\nbun ~/shop"');
  });

  test('SSH 设备只是主卡片上的一个标签，排在前面也不抢主设备', () => {
    const html = render([SSH, LOCAL], overviewOf([]));
    expect(html.split('data-testid="device-card"')).toHaveLength(2);
    expect(html).toContain('data-testid="device-chip-ssh-1"');
    expect(html).not.toContain('data-testid="device-chip-local-1"');
  });

  test('只有 SSH 设备：没有主设备，名称不是链接，也没有新建窗口', () => {
    const html = render([SSH], overviewOf([]));
    expect(html).toContain('data-testid="device-chip-ssh-1"');
    expect(html).not.toContain('data-testid="device-card"');
    expect(html).not.toContain('device-card-new-window-');
  });

  test('旧节点没有概览接口：不出负载行，窗口未知时给连接按钮', () => {
    const html = render([LOCAL], null);
    expect(html).not.toContain('data-testid="node-meters"');
    expect(html).toContain('未连接');
    expect(html).toContain('data-testid="device-card-connect-local-1"');
  });

  test('第一份回答到达前先占好负载行，不说「未连接」', () => {
    const html = render([LOCAL]);
    expect(html).toContain('data-testid="node-meters"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('未连接');
  });

  test('宿主的标签紧跟名称；没有主设备时标题行末尾换成宿主给的菜单', () => {
    const slots = { tag: <i id="tag" />, menu: <i id="menu" /> };
    const html = render([LOCAL], overviewOf([]), { slots });
    expect(html).toMatch(/build-farm<\/a><i id="tag">/);
    expect(html).not.toContain('id="menu"');
    const bare = render([SSH], overviewOf([]), { slots });
    expect(bare).toMatch(/build-farm<\/span><i id="tag">/);
    expect(bare).toContain('id="menu"');
  });

  test('暂时连不上：内容保留，新建窗口禁用；没有概览数据时不出占位', () => {
    const html = render([LOCAL], overviewOf([windowOf(1)]), { offline: true });
    expect(html).toContain('data-testid="node-meters"');
    expect(html).toContain('device-window-chip-local-1-@1"');
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="device-card-new-window-local-1"/
    );
    expect(render([LOCAL], undefined, { offline: true })).not.toContain('data-slot="skeleton"');
  });

  test('暂时连不上：连接按钮与空卡片的添加按钮禁用', () => {
    const disabled = (html: string, testId: string) =>
      new RegExp(`<button[^>]*disabled=""[^>]*data-testid="${testId}"`).test(html);
    for (const offline of [true, false]) {
      expect(disabled(render([], overviewOf([]), { offline }), 'devices-add-empty')).toBe(offline);
      expect(disabled(render([LOCAL], null, { offline }), 'device-card-connect-local-1')).toBe(
        offline
      );
      const row = renderNode(
        [SSH],
        null,
        <DevicePopoverRow
          device={SSH}
          onLeave={() => undefined}
          nodeId="n1"
          connection={{ ...CONNECTION, status: () => 'connected', isConnected: () => true }}
          roots={new Map()}
          dialogs={{ edit: () => undefined, remove: () => undefined }}
          offline={offline}
        />
      );
      expect(disabled(row, 'device-card-connect-ssh-1')).toBe(offline);
    }
  });

  test('暂时连不上：标题、窗口与「打开」都没有可去的地址', () => {
    const html = (offline: boolean) =>
      render([LOCAL], overviewOf([windowOf(1)]), { offline }) +
      renderNode(
        [SSH],
        null,
        <DevicePopoverRow
          device={SSH}
          onLeave={() => undefined}
          nodeId="n1"
          connection={CONNECTION}
          roots={new Map()}
          dialogs={{ edit: () => undefined, remove: () => undefined }}
          offline={offline}
        />
      );
    const links = [
      'device-card-open-local-1',
      'device-window-chip-local-1-@1',
      'device-card-open-ssh-1',
    ];
    const tag = (markup: string, testId: string) =>
      markup.match(new RegExp(`<a [^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
    for (const testId of links) {
      expect(tag(html(true), testId)).toContain('aria-disabled="true"');
      expect(tag(html(true), testId)).not.toContain('href=');
      expect(tag(html(false), testId)).toContain('href=');
    }
  });

  test('「更多」按钮的名称写明是哪一台机器', () => {
    expect(render([LOCAL], overviewOf([]))).toContain('aria-label="build-farm 更多"');
  });

  test('没有设备时给添加入口', () => {
    expect(render([], overviewOf([]))).toContain('data-testid="devices-add-empty"');
  });
});

test('fetchSystemOverview：404 是正常结论，其它失败才抛错', async () => {
  const client = (status: number) =>
    ({ fetch: async () => new Response('{}', { status }) }) as unknown as Parameters<
      typeof fetchSystemOverview
    >[0];
  expect(await fetchSystemOverview(client(404))).toBeNull();
  await expect(fetchSystemOverview(client(500))).rejects.toThrow();
});
