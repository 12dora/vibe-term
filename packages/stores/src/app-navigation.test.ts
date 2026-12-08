import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { navigateToAppUrl } from './app-navigation';
import { setNavigateBridge, setSidebarBridge } from './flow-bridges';

// bun 测试环境无 DOM：用最小 window 桩提供 location.origin。
// 导航/侧边栏走 flow-bridges 公共注册接口注入 spy，无需 mock 模块。

let navCalls: Array<{ to: string; opts?: { replace?: boolean } }> = [];
let sidebarCloseCalls: boolean[] = [];
let isMobile = true;

beforeEach(() => {
  navCalls = [];
  sidebarCloseCalls = [];
  isMobile = true;
  (globalThis as unknown as { window: { location: { origin: string } } }).window = {
    location: { origin: 'https://vibeterm.test' },
  };
  setNavigateBridge((to, opts) => {
    navCalls.push({ to, opts });
  });
  setSidebarBridge({
    get isMobile() {
      return isMobile;
    },
    setOpenMobile: (open: boolean) => {
      if (!open) sidebarCloseCalls.push(open);
    },
  });
});

afterEach(() => {
  setNavigateBridge(null);
  setSidebarBridge(null);
  (globalThis as unknown as { window?: unknown }).window = undefined;
});

describe('navigateToAppUrl', () => {
  test('pane 路由：SPA 导航(replace) + 关移动端 sidebar', () => {
    navigateToAppUrl('/devices/dev1/windows/win2/panes/%251');

    expect(navCalls).toEqual([
      { to: '/devices/dev1/windows/win2/panes/%251', opts: { replace: true } },
    ]);
    expect(sidebarCloseCalls).toEqual([false]);
  });

  test('非移动端：仍导航，但不触发关闭 sidebar', () => {
    isMobile = false;
    navigateToAppUrl('/devices/dev1/windows/win2/panes/p3');

    expect(navCalls).toEqual([
      { to: '/devices/dev1/windows/win2/panes/p3', opts: { replace: true } },
    ]);
    expect(sidebarCloseCalls).toEqual([]);
  });

  test('服务端绝对 URL（带 origin / loopback siteUrl）：抽 pathname 后导航到当前 origin 的同路径', () => {
    // tmux bell/notification 的 paneUrl 来自服务端，形如 `${siteUrl}/devices/...`，siteUrl 可能是 loopback。
    navigateToAppUrl('http://127.0.0.1:9883/devices/dev1/windows/win2/panes/%251');

    // 导航目标是 pathname（去掉 loopback origin），避免整页跳到 127.0.0.1。
    expect(navCalls).toEqual([
      { to: '/devices/dev1/windows/win2/panes/%251', opts: { replace: true } },
    ]);
  });

  test('跨节点路由与坏转义 pane 段：导航目标保持原样不抛', () => {
    const nodeId = 'bb'.repeat(16);
    expect(() => navigateToAppUrl(`/n/${nodeId}/devices/d1/windows/%401/panes/%2`)).not.toThrow();
    expect(() => navigateToAppUrl('/devices/d1/windows/@1/panes/%zz')).not.toThrow();

    expect(navCalls.map((call) => call.to)).toEqual([
      `/n/${nodeId}/devices/d1/windows/%401/panes/%2`,
      '/devices/d1/windows/@1/panes/%zz',
    ]);
  });

  test('其它页面路由（/settings）：同样走 router', () => {
    navigateToAppUrl('/settings');

    expect(navCalls).toEqual([{ to: '/settings', opts: { replace: true } }]);
  });
});

describe('navigateToAppUrl 的 replace 选项', () => {
  test('显式 replace:false 压栈；省略或 true 仍是 replace', () => {
    navigateToAppUrl('/file/abc', { replace: false });
    navigateToAppUrl('/file/abc', {});
    navigateToAppUrl('/file/abc', { replace: true });
    navigateToAppUrl('/file/abc');

    expect(navCalls.map((call) => call.opts?.replace)).toEqual([false, true, true, true]);
  });
});
