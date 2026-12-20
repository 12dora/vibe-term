import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiClient } from '@vibeterm/api-client';
import { type FileRootDto, I18N_RESOURCES, VIRTUAL_HOME_ROOT_ID } from '@vibeterm/shared';
import { createAppRuntime } from '@vibeterm/stores';
import { RuntimeProvider } from '@vibeterm/stores/react';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import i18next from 'i18next';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';

import { FileRootRow } from './file-root-row';

installWindowStorage();

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

let runtimeSeq = 0;

function render(node: ReactElement): string {
  const runtime = createAppRuntime({
    nodeId: 'self',
    storagePrefix: `file-root-row-test-${runtimeSeq++}:`,
  });
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={new QueryClient()}>
        <RuntimeProvider runtime={runtime}>{node}</RuntimeProvider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}

function switchTag(html: string, id: string): string {
  const match = html.match(
    new RegExp(`<[a-z]+[^>]*data-testid="settings-files-root-enabled-${id}"[^>]*>`)
  );
  expect(match).not.toBeNull();
  return match?.[0] ?? '';
}

describe('FileRootRow', () => {
  const client = new ApiClient('');

  test('虚拟 home-root 只读展示：禁用开关、带默认标识、不渲染编辑与删除按钮', () => {
    const virtualRoot: FileRootDto = {
      id: VIRTUAL_HOME_ROOT_ID,
      deviceId: 'mac-local',
      deviceName: 'Mac',
      deviceType: 'local',
      path: '/home/alice',
      name: 'home',
      enabled: true,
      sortOrder: 0,
      virtual: true,
    };
    const html = render(
      <FileRootRow root={virtualRoot} client={client} onEdit={() => undefined} />
    );
    expect(html).toContain(`data-testid="settings-files-root-virtual-${VIRTUAL_HOME_ROOT_ID}"`);
    expect(html).not.toContain(`data-testid="settings-files-root-edit-${VIRTUAL_HOME_ROOT_ID}"`);
    expect(html).not.toContain(`data-testid="settings-files-root-delete-${VIRTUAL_HOME_ROOT_ID}"`);
    expect(switchTag(html, VIRTUAL_HOME_ROOT_ID)).toContain('data-disabled=""');
  });

  test('持久化根目录保留启用开关、编辑与删除按钮', () => {
    const persistedRoot: FileRootDto = {
      id: 'root-slash',
      deviceId: 'mac-local',
      deviceName: 'Mac',
      deviceType: 'local',
      path: '/',
      name: '/',
      enabled: true,
      sortOrder: 0,
    };
    const html = render(
      <FileRootRow root={persistedRoot} client={client} onEdit={() => undefined} />
    );
    expect(html).not.toContain('data-testid="settings-files-root-virtual-root-slash"');
    expect(html).toContain('data-testid="settings-files-root-edit-root-slash"');
    expect(html).toContain('data-testid="settings-files-root-delete-root-slash"');
    expect(switchTag(html, 'root-slash')).not.toContain('data-disabled=""');
  });
});
