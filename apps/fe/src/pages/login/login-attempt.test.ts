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
import { attemptLogin, clearRejectedSession } from './login-attempt';

const NODE_B = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const mounted = () => true;
const left = () => false;

/** 用不同的 `uid` 区分是哪一次建的会话。 */
function establish(uid: string) {
  return establishSessionFromSeed(new Uint8Array(32).fill(0x11), {
    uid,
    entryNodeId: '0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e',
    rootEpoch: 0,
    hasTotp: false,
  });
}

const attempt = (active: () => boolean, uid: string, result: LoginNodeResult) =>
  attemptLogin(active, async () => {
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
    let active = true;
    const first = attemptLogin(
      () => active,
      async () => {
        await establish('abandoned');
        active = false;
        return { ok: true };
      }
    );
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
