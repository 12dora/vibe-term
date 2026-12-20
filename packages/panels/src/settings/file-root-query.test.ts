import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { type ApiClient, FileApiError } from '@vibeterm/api-client';
import { type FileRootDto, I18N_RESOURCES, VIRTUAL_HOME_ROOT_ID } from '@vibeterm/shared';

import {
  type FileRootDeviceGroup,
  type FileRootEntry,
  collectFileRootClients,
  filterFileRootEntries,
  isVirtualFileRoot,
  resolveFileRootClient,
  resolveFileRootErrorMessage,
  resolveFileRootsListState,
} from './file-root-query';

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

function client(id: string): ApiClient {
  return { id } as unknown as ApiClient;
}

describe('resolveFileRootsListState', () => {
  test('查询失败且无数据时进入 error 态（不再伪装成 empty）', () => {
    expect(resolveFileRootsListState({ isLoading: false, isError: true, entryCount: 0 })).toBe(
      'error'
    );
  });

  test('加载中优先于其他状态', () => {
    expect(resolveFileRootsListState({ isLoading: true, isError: false, entryCount: 0 })).toBe(
      'loading'
    );
    expect(resolveFileRootsListState({ isLoading: true, isError: true, entryCount: 0 })).toBe(
      'loading'
    );
  });

  test('成功但无数据时为 empty', () => {
    expect(resolveFileRootsListState({ isLoading: false, isError: false, entryCount: 0 })).toBe(
      'empty'
    );
  });

  test('有数据时渲染列表，后台重取失败也保留旧数据', () => {
    expect(resolveFileRootsListState({ isLoading: false, isError: false, entryCount: 2 })).toBe(
      'ready'
    );
    expect(resolveFileRootsListState({ isLoading: false, isError: true, entryCount: 2 })).toBe(
      'ready'
    );
  });
});

describe('collectFileRootClients', () => {
  const fallback = client('fallback');

  test('未注入分组时只用 runtime 自身的 client', () => {
    expect(collectFileRootClients(undefined, fallback)).toEqual([fallback]);
  });

  test('分组缺省 client 时回落到 runtime，并按引用去重', () => {
    const remote = client('remote');
    const groups: FileRootDeviceGroup[] = [
      { label: 'local', devices: [] },
      { label: 'remote-a', devices: [], apiClient: remote },
      { label: 'remote-b', devices: [], apiClient: remote },
    ];
    expect(collectFileRootClients(groups, fallback)).toEqual([fallback, remote]);
  });

  test('空分组数组不产生任何 client', () => {
    expect(collectFileRootClients([], fallback)).toEqual([]);
  });
});

describe('resolveFileRootClient', () => {
  const fallback = client('fallback');
  const remote = client('remote');
  const groups: FileRootDeviceGroup[] = [
    { label: 'local', devices: [{ id: 'd1', name: 'laptop' }] },
    { label: 'remote', devices: [{ id: 'd2', name: 'server' }], apiClient: remote },
  ];

  test('按设备所属分组挑选落盘 client', () => {
    expect(resolveFileRootClient(groups, fallback, 'd2')).toBe(remote);
    expect(resolveFileRootClient(groups, fallback, 'd1')).toBe(fallback);
  });

  test('设备不属于任何分组或未注入分组时回落', () => {
    expect(resolveFileRootClient(groups, fallback, 'unknown')).toBe(fallback);
    expect(resolveFileRootClient(undefined, fallback, 'd2')).toBe(fallback);
  });
});

describe('filterFileRootEntries', () => {
  const entries: FileRootEntry[] = [
    { root: { id: 'r1', deviceId: 'd1', path: '/a' } as FileRootDto, client: client('c1') },
    { root: { id: 'r2', deviceId: 'd2', path: '/b' } as FileRootDto, client: client('c1') },
  ];

  test('单设备模式只留该设备的 roots', () => {
    expect(filterFileRootEntries(entries, 'd2').map((entry) => entry.root.id)).toEqual(['r2']);
  });

  test('未锁定设备时原样返回', () => {
    expect(filterFileRootEntries(entries, undefined)).toBe(entries);
  });
});

describe('isVirtualFileRoot', () => {
  test('识别 virtual 标记与虚拟 home-root id', () => {
    expect(isVirtualFileRoot({ id: VIRTUAL_HOME_ROOT_ID, virtual: true })).toBe(true);
    expect(isVirtualFileRoot({ id: VIRTUAL_HOME_ROOT_ID })).toBe(true);
    expect(isVirtualFileRoot({ id: 'custom-virtual', virtual: true })).toBe(true);
    expect(isVirtualFileRoot({ id: 'persisted-id' })).toBe(false);
    expect(isVirtualFileRoot({ id: 'persisted-id', virtual: false })).toBe(false);
  });
});

describe('resolveFileRootErrorMessage', () => {
  test('已知文件错误码（如 root_virtual）翻译为本地化文案，不透出原始码', () => {
    const err = new FileApiError(400, 'root_virtual', 'root_virtual');
    const msg = resolveFileRootErrorMessage(err, '更新目录失败', i18n.t);
    expect(msg).toBe(i18n.t('files.error.root_virtual'));
    expect(msg).not.toBe('root_virtual');
  });

  test('无业务错误码时沿用服务端文案，非 FileApiError 时回落到默认文案', () => {
    const serverMsg = new FileApiError(400, '该目录已配置');
    expect(resolveFileRootErrorMessage(serverMsg, '更新目录失败', i18n.t)).toBe('该目录已配置');
    expect(resolveFileRootErrorMessage(new Error('boom'), '更新目录失败', i18n.t)).toBe(
      '更新目录失败'
    );
  });
});
