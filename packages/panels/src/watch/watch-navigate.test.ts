import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { nodeAppPath } from '@vibeterm/api-client';
import type { AppRuntime } from '@vibeterm/stores';
import { createBrowserHostServices, setNavigateBridge, setSidebarBridge } from '@vibeterm/stores';
import { navigateToWatchUrl } from './watch-events-init';

const NODE_B = 'bb'.repeat(16);

let navCalls: Array<{ to: string; opts?: { replace?: boolean } }> = [];

beforeEach(() => {
  navCalls = [];
  (globalThis as unknown as { window: { location: { origin: string } } }).window = {
    location: { origin: 'https://vibeterm.test' },
  };
  setNavigateBridge((to, opts) => {
    navCalls.push({ to, opts });
  });
  setSidebarBridge({ isMobile: false, setOpenMobile: () => {} });
});

afterEach(() => {
  setNavigateBridge(null);
  setSidebarBridge(null);
});

function watchRuntime(): AppRuntime {
  return {
    nodeId: NODE_B,
    host: createBrowserHostServices({ appPath: (path) => nodeAppPath(NODE_B, path) }),
  } as AppRuntime;
}

describe('navigateToWatchUrl', () => {
  test('tmux pane id %2 / 坏转义 %zz / 已编码 %252 不抛，导航目标带 /n/<id> 且保持原段', () => {
    const runtime = watchRuntime();

    for (const pane of ['%2', '%zz', '%252']) {
      expect(() =>
        navigateToWatchUrl(runtime, `/devices/d1/windows/@1/panes/${pane}`)
      ).not.toThrow();
    }
    expect(navCalls).toEqual(
      ['%2', '%zz', '%252'].map((pane) => ({
        to: `/n/${NODE_B}/devices/d1/windows/@1/panes/${pane}`,
        opts: { replace: true },
      }))
    );
  });
});
