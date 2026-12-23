// 「新建窗口」的编排：先连、等新快照、新建、认出新窗口；失败与中止各有结论。

import { describe, expect, test } from 'bun:test';
import type { AppRuntime } from '@vibeterm/stores';
import { openNewWindow } from './open-new-window';

type Store = AppRuntime['stores']['tmux'];

const pane = (id: string) => ({ id, index: 0, active: true });
const snapshot = (...ids: string[]) => ({
  session: { windows: ids.map((id) => ({ id: `@${id}`, panes: [pane(`%${id}`)] })) },
});

function fakeStore(initial: Record<string, unknown>) {
  const created: string[] = [];
  const listeners = new Set<(state: unknown) => void>();
  let state: Record<string, unknown> = {
    deviceConnected: {},
    deviceErrors: {},
    snapshots: {},
    createWindow: (id: string) => created.push(id),
    clearPendingCreation: () => undefined,
    ...initial,
  };
  return {
    created,
    set(patch: Record<string, unknown>) {
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state);
    },
    store: {
      getState: () => state,
      subscribe: (listener: (next: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as Store,
    listeners,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('openNewWindow', () => {
  test('已连接：直接新建，出现新窗口即给出位置', async () => {
    const fake = fakeStore({ deviceConnected: { d: true }, snapshots: { d: snapshot('1') } });
    let connects = 0;
    const result = openNewWindow({
      store: fake.store,
      deviceId: 'd',
      connect: () => {
        connects += 1;
      },
      signal: new AbortController().signal,
    });
    await settle();
    expect(fake.created).toEqual(['d']);
    fake.set({ snapshots: { d: snapshot('1', '2') } });
    expect(await result).toEqual({ status: 'opened', windowId: '@2', paneId: '%2' });
    expect(connects).toBe(0);
    expect(fake.listeners.size).toBe(0);
  });

  test('未连接：先连，留在 store 里的旧快照不算数', async () => {
    const fake = fakeStore({ snapshots: { d: snapshot('1') } });
    const result = openNewWindow({
      store: fake.store,
      deviceId: 'd',
      connect: () => fake.set({ deviceConnected: { d: true } }),
      signal: new AbortController().signal,
    });
    await settle();
    expect(fake.created).toEqual([]);
    fake.set({ snapshots: { d: snapshot('1', '5') } });
    await settle();
    expect(fake.created).toEqual(['d']);
    fake.set({ snapshots: { d: snapshot('1', '5', '6') } });
    expect(await result).toMatchObject({ status: 'opened', windowId: '@6' });
  });

  test('连接出错、建窗超时、中途离开', async () => {
    const run = (
      fake: ReturnType<typeof fakeStore>,
      signal = new AbortController().signal,
      connect: () => void = () => undefined
    ) => openNewWindow({ store: fake.store, deviceId: 'd', connect, signal, timeoutMs: 5 });

    const failing = fakeStore({});
    expect(
      await run(failing, undefined, () => failing.set({ deviceErrors: { d: { type: 'timeout' } } }))
    ).toEqual({ status: 'connectFailed' });

    const silent = fakeStore({ deviceConnected: { d: true }, snapshots: { d: snapshot() } });
    expect(await run(silent)).toEqual({ status: 'windowFailed' });

    const abort = new AbortController();
    const leaving = run(fakeStore({}), abort.signal);
    abort.abort();
    expect(await leaving).toEqual({ status: 'aborted' });
  });
});
