// 节点会话 / 访问令牌 cookie 名与会话内部头的解析；谁在何时下发由各调用方决定。

export const NODE_SESSION_COOKIE_PREFIX = 'vibeterm_s_';
/** tmex 时期的会话 cookie 前缀：混合版本期同时签发与读取，全网 ≥2.0 后可删。 */
export const LEGACY_NODE_SESSION_COOKIE_PREFIX = 'tmex_s_';
/** 新名在前：读取按此顺序回退。 */
export const NODE_SESSION_COOKIE_PREFIXES = [
  NODE_SESSION_COOKIE_PREFIX,
  LEGACY_NODE_SESSION_COOKIE_PREFIX,
] as const;
/** 机器访问令牌 cookie：`vibeterm_t_self`（本机）/ `vibeterm_t_<nodeId>`（转发）。 */
export const ACCESS_TOKEN_COOKIE_PREFIX = 'vibeterm_t_';

export function accessTokenCookieName(nodeId: string): string {
  return `${ACCESS_TOKEN_COOKIE_PREFIX}${nodeId}`;
}

export function nodeSessionCookieName(nodeId: string): string {
  return `${NODE_SESSION_COOKIE_PREFIX}${nodeId}`;
}

/** `x-vibeterm-set-session: <sid>;<maxAgeSec>`；`;0` 是登出（sid 为空）。 */
export function parseSetSessionHeader(value: string): { sid: string; maxAgeSec: number } | null {
  const split = value.indexOf(';');
  if (split === -1) return null;
  const sid = value.slice(0, split).trim();
  const maxAgeSec = Number(value.slice(split + 1).trim());
  if (!Number.isFinite(maxAgeSec)) return null;
  return { sid, maxAgeSec };
}
