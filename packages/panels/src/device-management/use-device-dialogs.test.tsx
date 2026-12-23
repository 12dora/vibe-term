// 卡片共用的对话框：节点离线时全部收起。

import { expect, test } from 'bun:test';
import type { Device } from '@vibeterm/shared';
import { createAppRuntime } from '@vibeterm/stores';
import { RuntimeProvider } from '@vibeterm/stores/react';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import { type ReactElement, type ReactNode, useRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { type DeviceDialogs, useDeviceDialogs } from './use-device-dialogs';

installWindowStorage();

const DEVICE: Device = {
  id: 'ssh-1',
  name: 'db-replica',
  type: 'ssh',
  authMode: 'auto',
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const KEY = ['devices'];
const NODE = { runtimeNodeId: 'n1', name: 'build-farm', isSelf: false };

/** 打开一个对话框之后，编辑 / 删除 / 目录三个里哪些是开着的。 */
function opened(open: (dialogs: DeviceDialogs) => void, offline: boolean): boolean[] {
  let element: ReactNode = null;
  function Probe() {
    const result = useDeviceDialogs(NODE, KEY, offline);
    const done = useRef(false);
    if (!done.current) {
      done.current = true;
      open(result.dialogs);
    }
    element = result.element;
    return null;
  }
  const runtime = createAppRuntime({ nodeId: 'self', storagePrefix: 'device-dialogs-test:' });
  renderToStaticMarkup(
    <RuntimeProvider runtime={runtime}>
      <Probe />
    </RuntimeProvider>
  );
  runtime.dispose();
  type Child = ReactElement<{ device: Device | null; open?: boolean }> | null | false;
  const [edit, remove, files] = (element as unknown as ReactElement<{ children: Child[] }>).props
    .children;
  return [
    Boolean(edit),
    Boolean(remove ? remove.props.device : null),
    Boolean(files ? files.props.open : null),
  ];
}

test('节点离线：编辑、删除确认与目录对话框都收起', () => {
  const cases: [(dialogs: DeviceDialogs) => void, boolean[]][] = [
    [(dialogs) => dialogs.edit(DEVICE), [true, false, false]],
    [(dialogs) => dialogs.remove(DEVICE), [false, true, false]],
    [(dialogs) => dialogs.files?.(DEVICE), [false, false, true]],
  ];
  for (const [open, online] of cases) {
    expect(opened(open, false)).toEqual(online);
    expect(opened(open, true)).toEqual([false, false, false]);
  }
});
