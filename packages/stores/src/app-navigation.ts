// 把 toast / 浏览器通知里的 app 内跳转统一走 router SPA 导航（默认 replace），
// 一律不再用 window.location.href，避免整页刷新 / 被服务端持久化的 siteUrl 污染 origin（issue #32）。
import { bridgeCloseMobileSidebar, bridgeNavigate } from './flow-bridges';

// 服务端构造的 paneUrl 是带 origin 的绝对 URL（${siteUrl}/devices/...，siteUrl 可能是 loopback——正是 issue #32 根因），
// 客户端 buildPaneUrl 则是相对路径。统一抽取 pathname，确保导航到当前 origin 的同路径。
export function toAppPath(url: string): string {
  try {
    const u = new URL(url, window.location.origin);
    return u.pathname + u.search + u.hash;
  } catch {
    return url;
  }
}

/** 默认 replace（toast / 通知跳转不该堆历史）；调用方显式传 `replace: false` 才压栈。 */
export function navigateToAppUrl(url: string, opts?: { replace?: boolean }): void {
  bridgeNavigate(toAppPath(url), { replace: opts?.replace !== false });
  bridgeCloseMobileSidebar();
}
