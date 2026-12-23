// 登录尝试与已有会话：没登上不动原有会话，离开页面的尝试不接管、也不清掉后来的会话。

import { beforeEach, describe, expect, test } from 'bun:test';
import {
  clearSessionKey,
  getSessionKey,
  readSessionSecrets,
  resetNodeLoginsForTest,
} from '@/auth/session-key-store';
import type { LoginNodeResult } from '@/auth/session-key-types';
import { establishSessionFromSeed } from '@/auth/session-login';
import { popKeys, popNodeIds, popNodes } from '@/auth/session-pop-client';
import { attemptLogin, clearRejectedSession } from './login-attempt';

const NODE_B = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const mounted = new AbortController().signal;
const left = AbortSignal.abort();

/** 用不同的 `uid` 区分是哪一次建的会话。 */
function establish(uid: string) {
  return establishSessionFromSeed(new Uint8Array(32).fill(0x11), {
    uid,
    entryNodeId: '0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e',
    rootEpoch: 0,
    hasTotp: false,
  });
}

const attempt = (signal: AbortSignal, uid: string, result: LoginNodeResult) =>
  attemptLogin(signal, async () => {
    await establish(uid);
    return result;
  });

beforeEach(async () => {
  await clearSessionKey();
  resetNodeLoginsForTest();
});

describe('attemptLogin', () => {
  test('登上了就换成新会话', async () => {
    await establish('old');
    await attempt(mounted, 'new', { ok: true });
    expect(getSessionKey()?.uid).toBe('new');
  });

  test('没登上（凭证、网络、限流）原有会话都原样留着', async () => {
    await establish('old');
    const before = readSessionSecrets();
    for (const code of [
      'INVALID_CREDENTIALS',
      'PASSKEY_INVALID',
      'NETWORK_ERROR',
      'RATE_LIMITED',
    ]) {
      await attempt(mounted, 'new', { ok: false, code });
      await clearRejectedSession(code, NODE_B, mounted);
      expect(readSessionSecrets()).toBe(before);
    }
    expect(before?.delegationSig.some((byte) => byte !== 0)).toBe(true);
  });

  test('通行密钥仪式没做成（null）同样装回原有会话', async () => {
    await establish('old');
    expect(await attemptLogin(mounted, async () => null)).toBeNull();
    expect(getSessionKey()?.uid).toBe('old');
  });

  test('已离开登录页：排着队的不再开始', async () => {
    let ran = false;
    const result = await attemptLogin(left, async () => {
      ran = true;
      return { ok: true };
    });
    expect(result).toBeNull();
    expect(ran).toBe(false);
  });

  test('跑到一半离开：不接管会话，也不影响后一次登录', async () => {
    await establish('old');
    const page = new AbortController();
    const first = attemptLogin(page.signal, async () => {
      await establish('abandoned');
      page.abort();
      return { ok: true };
    });
    const second = attemptLogin(mounted, async () => {
      // 前一次已经落定：装回来的是原有会话，不是它半路建的那份。
      expect(getSessionKey()?.uid).toBe('old');
      await establish('later');
      return { ok: true };
    });
    await Promise.all([first, second]);
    expect(getSessionKey()?.uid).toBe('later');
  });
});

describe('clearRejectedSession', () => {
  test('登录本机时凭证被拒：照旧整个清掉', async () => {
    await establish('old');
    await clearRejectedSession('INVALID_CREDENTIALS', null, mounted);
    expect(getSessionKey()).toBeNull();
  });

  /** 会话钥没落盘（TOTP 登录后刷新）、只剩入口的 PoP 绑定。 */
  function bindEntry(expiresAt: number) {
    popKeys.set('pk', {
      key: {} as CryptoKey,
      sessPk: new Uint8Array(32),
      leases: 0,
      persisted: Promise.resolve(true),
    });
    popNodes.set('self', { pk: 'pk', expiresAt });
  }

  test('登录别的节点被拒：只剩入口的 PoP 绑定也算有会话，绑定留着', async () => {
    bindEntry(Date.now() + 60_000);
    await clearRejectedSession('PASSKEY_INVALID', NODE_B, mounted);
    expect(popNodeIds()).toEqual(['self']);
  });

  test('登录别的节点被拒：会话钥与有效绑定都没有，照旧整个清掉', async () => {
    bindEntry(Date.now() - 1);
    await clearRejectedSession('PASSKEY_INVALID', NODE_B, mounted);
    expect(popNodes.size).toBe(0);
  });

  test('不是凭证问题什么都不清', async () => {
    await establish('old');
    await clearRejectedSession('NETWORK_ERROR', null, mounted);
    expect(getSessionKey()?.uid).toBe('old');
  });

  test('已离开登录页：不清掉后来的会话', async () => {
    await establish('later');
    await clearRejectedSession('INVALID_CREDENTIALS', null, left);
    expect(getSessionKey()?.uid).toBe('later');
  });
});
