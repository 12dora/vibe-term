// 一次登录尝试与手上已有会话的关系：怎样算登上、没登上时留下什么。

import { isCredentialFailure } from '@/auth/login-errors';
import { clearLocalDeviceCaches } from '@/auth/logout-local-caches';
import { clearSessionKey, replaceSessionKey, restoreSessionKey } from '@/auth/session-key-store';
import type { LoginNodeResult } from '@/auth/session-key-types';
import { loadPopState, popNodeIds } from '@/auth/session-pop-client';
import { SELF_NODE_ID } from '@vibeterm/api-client';

/**
 * 跑一次登录尝试。没登上（含抛异常）就撤掉这次的会话钥、原样装回之前那份；
 * 已经离开登录页的（`signal` 已中止）不再开始，跑到一半的也不接管会话。
 */
export function attemptLogin(
  signal: AbortSignal,
  run: () => Promise<LoginNodeResult | null>
): Promise<LoginNodeResult | null> {
  return replaceSessionKey<LoginNodeResult | null>(
    async () => (signal.aborted ? null : run()),
    (result) => result?.ok === true && !signal.aborted
  );
}

/**
 * 凭证被拒后的清理：连盘上那份一起删干净再放用户重试，中途刷新不该把作废的会话钥恢复回来；
 * 顺带清掉按 node 落盘的拓扑与设备快照，换账号后不该还画着上一个账号的设备名。
 *
 * `?node=` 登录别的节点时手上还有入口的会话就什么都不清：一个节点登录失败不该让入口登出。
 * 会话钥不一定在（开了 TOTP 的不落盘，也比会话先到期），入口的 PoP 绑定还有效同样算。
 * 离开登录页之后也不清，那时的会话可能已经是后一次登录的。
 */
export async function clearRejectedSession(
  code: string | undefined,
  targetNode: string | null,
  signal: AbortSignal
): Promise<void> {
  if (!isCredentialFailure(code)) return;
  if (targetNode && (await hasEntrySession())) return;
  if (signal.aborted) return;
  await clearSessionKey();
  clearLocalDeviceCaches();
}

async function hasEntrySession(): Promise<boolean> {
  if (await restoreSessionKey()) return true;
  await loadPopState();
  return popNodeIds().includes(SELF_NODE_ID);
}
