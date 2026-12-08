import { describe, expect, test } from 'bun:test';
import type { GatewayTransportCommand } from '@vibeterm/ws-client';
import type { RuntimeCore } from './runtime';
import type { TmuxState } from './tmux-state';
import { createTmuxWindowActions } from './tmux-window-actions';

function createHarness() {
  const commands: GatewayTransportCommand[] = [];
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let state = { pendingCreation: {}, snapshots: {} } as unknown as TmuxState;

  const core = {
    transport: {
      send(command: GatewayTransportCommand) {
        commands.push(command);
      },
    },
  } as unknown as RuntimeCore;

  const paneSubscriptions = {
    setManualSubscriptions: (...args: unknown[]) => {
      calls.push({ name: 'setManualSubscriptions', args });
    },
    mountPane: (...args: unknown[]) => {
      calls.push({ name: 'mountPane', args });
      return () => {};
    },
    requestPaneScreen: (...args: unknown[]) => {
      calls.push({ name: 'requestPaneScreen', args });
    },
    fetchPaneHistory: (...args: unknown[]) => {
      calls.push({ name: 'fetchPaneHistory', args });
    },
  } as unknown as Parameters<typeof createTmuxWindowActions>[1]['paneSubscriptions'];

  const actions = createTmuxWindowActions(core, {
    setState: (partial) => {
      const next = typeof partial === 'function' ? partial(state) : partial;
      state = { ...state, ...next };
    },
    paneSubscriptions,
  });

  const setWindows = (
    deviceId: string,
    windows: Array<{ id: string; panes: Array<{ id: string }> }>
  ) => {
    state = {
      ...state,
      snapshots: { ...state.snapshots, [deviceId]: { deviceId, session: { windows } } },
    } as unknown as TmuxState;
  };

  return { actions, commands, calls, getState: () => state, setWindows };
}

describe('tmux window actions', () => {
  test('结构与输入动作按契约下发命令', () => {
    const h = createHarness();
    h.actions.sendInput('d', '%1', 'ls', true);
    h.actions.paste('d', '%1', 'text');
    h.actions.closeWindow('d', '@1');
    h.actions.closePane('d', '%1');
    h.actions.renameWindow('d', '@1', 'name');
    h.actions.splitPane('d', '%1', 'right', '/tmp');
    h.actions.renamePane('d', '%1', 'pane');
    h.actions.movePane('d', '%1', '%2', 'right');
    h.actions.breakPane('d', '%1');

    expect(h.commands).toEqual([
      { type: 'terminal-input', deviceId: 'd', paneId: '%1', data: 'ls', isComposing: true },
      { type: 'terminal-paste', deviceId: 'd', paneId: '%1', data: 'text' },
      { type: 'close-window', deviceId: 'd', windowId: '@1' },
      { type: 'close-pane', deviceId: 'd', paneId: '%1' },
      { type: 'rename-window', deviceId: 'd', windowId: '@1', name: 'name' },
      { type: 'split-pane', deviceId: 'd', paneId: '%1', direction: 'right', cwd: '/tmp' },
      { type: 'rename-pane', deviceId: 'd', paneId: '%1', name: 'pane' },
      { type: 'move-pane', deviceId: 'd', srcPaneId: '%1', dstPaneId: '%2', position: 'right' },
      { type: 'break-pane', deviceId: 'd', paneId: '%1' },
    ]);
  });

  test('缺失 deviceId / paneId 或自移动时静默返回', () => {
    const h = createHarness();
    h.actions.sendInput('', '%1', 'ls');
    h.actions.paste('d', '', 'text');
    h.actions.createWindow('');
    h.actions.closeWindow('d', '');
    h.actions.splitPane('', '%1', 'down');
    h.actions.movePane('d', '%1', '%1', 'left');
    h.actions.subscribePanes('', ['%1']);
    h.actions.requestPaneScreen('d', '');

    expect(h.commands).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.actions.mountPane('d', '')).toBeInstanceOf(Function);
    expect(h.calls).toEqual([]);
  });

  test('createWindow 记下发起时已知的窗口 id，clearPendingCreation 删除', () => {
    const h = createHarness();
    h.setWindows('d', [
      { id: '@1', panes: [{ id: '%1' }] },
      { id: '@2', panes: [{ id: '%2' }] },
    ]);
    h.actions.createWindow('d', 'shell', '/tmp');

    expect(h.commands).toEqual([
      { type: 'create-window', deviceId: 'd', name: 'shell', cwd: '/tmp' },
    ]);
    expect(h.getState().pendingCreation.d).toMatchObject({
      kind: 'window',
      knownWindowIds: ['@1', '@2'],
    });

    h.actions.clearPendingCreation('d');
    expect('d' in h.getState().pendingCreation).toBe(false);

    h.actions.createWindow('no-snapshot');
    expect(h.getState().pendingCreation['no-snapshot']).toBeUndefined();
  });

  test('splitPane 记下被分屏窗口与其已知 pane id；pane 不在快照里时不记账', () => {
    const h = createHarness();
    h.setWindows('d', [
      { id: '@1', panes: [{ id: '%1' }] },
      { id: '@2', panes: [{ id: '%2' }, { id: '%3' }] },
    ]);
    h.actions.splitPane('d', '%3', 'down');
    expect(h.getState().pendingCreation.d).toMatchObject({
      kind: 'pane',
      windowId: '@2',
      knownPaneIds: ['%2', '%3'],
    });

    h.actions.clearPendingCreation('d');
    h.actions.splitPane('d', '%404', 'right');
    expect(h.getState().pendingCreation.d).toBeUndefined();
  });

  test('pane 订阅门面透传到 PaneSubscriptionManager', () => {
    const h = createHarness();
    h.actions.subscribePanes('d', ['%1', '%2']);
    h.actions.mountPane('d', '%1');
    h.actions.requestPaneScreen('d', '%1');
    h.actions.fetchPaneHistory('d', '%1');

    expect(h.calls).toEqual([
      { name: 'setManualSubscriptions', args: ['d', ['%1', '%2']] },
      { name: 'mountPane', args: ['d', '%1'] },
      { name: 'requestPaneScreen', args: ['d', '%1'] },
      { name: 'fetchPaneHistory', args: ['d', '%1', null] },
    ]);
  });
});
