// 两步验证登录：seed 的去留、本地核对根公钥，以及验证码被拒后不重新派生就能再试。

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { AuthApi, AuthModeResponse } from '@vibeterm/api-client/auth/index';
import { encodeBase64url, rootKeyFromSeed } from '@vibeterm/shared/auth';
import {
  clearSessionKey,
  getSessionKey,
  readSessionSecrets,
  resetNodeLoginsForTest,
} from './session-key-store';
import type { LoginNodeResult } from './session-key-types';
import { derivePasswordSeed, establishSessionFromSeed } from './session-login';
import { type TotpLogin, isTotpRejection, prepareTotpLogin } from './totp-login';

const KDF = {
  salt: encodeBase64url(new Uint8Array(16).fill(0x05)),
  memory_kib: 64,
  iterations: 1,
  parallelism: 1,
};

const MODE: AuthModeResponse = {
  mode: 'mesh',
  nodeId: '0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e',
  uid: 'user-1',
  username: 'alice',
  kdfParams: KDF,
  passkeysForThisOrigin: false,
  passkeyAvailable: false,
  totpEnabled: true,
  rootEpoch: 0,
  rootPublicKey: null,
};

const noPrompt = () => undefined;

function prepare(
  login: () => Promise<LoginNodeResult>,
  overrides: Partial<Parameters<typeof prepareTotpLogin>[0]> = {}
): Promise<TotpLogin> {
  return prepareTotpLogin({
    mode: MODE,
    uid: 'user-1',
    password: 'secret',
    kdfParams: KDF,
    api: {} as AuthApi,
    login,
    ...overrides,
  });
}

/** 依次返回这些结果，并记下每次登录时内存里的验证码与 k_totp。 */
function scripted(results: LoginNodeResult[]) {
  const seen: { code: string | null; kTotp: string }[] = [];
  const login = async () => {
    const secrets = readSessionSecrets();
    seen.push({
      code: secrets?.totpCode ?? null,
      kTotp: encodeBase64url(secrets?.kTotp ?? new Uint8Array()),
    });
    return results[seen.length - 1] as LoginNodeResult;
  };
  return { login, seen };
}

afterEach(async () => {
  await clearSessionKey();
  resetNodeLoginsForTest();
});

describe('prepareTotpLogin', () => {
  test('mode 给了根公钥且核对不上：当场拒绝，不登录', async () => {
    const { login, seen } = scripted([]);
    const other = rootKeyFromSeed(new Uint8Array(32).fill(0x11)).publicKey;
    const attempt = prepare(login, { mode: { ...MODE, rootPublicKey: encodeBase64url(other) } });
    await expect(attempt).rejects.toMatchObject({ code: 'ROOT_KEY_MISMATCH' });
    expect(seen).toEqual([]);
  });

  test('核对得上时照常要验证码', async () => {
    const rootPublicKey = encodeBase64url(
      rootKeyFromSeed(await derivePasswordSeed('secret', KDF)).publicKey
    );
    const { login } = scripted([{ ok: true }]);
    const pending = await prepare(login, { mode: { ...MODE, rootPublicKey } });
    expect(await pending.submit('123456', noPrompt)).toEqual({ ok: true });
    expect(getSessionKey()?.hasTotp).toBe(true);
  });

  test('验证码被拒：不留会话钥，换一个码用同一份密钥再试', async () => {
    const { login, seen } = scripted([{ ok: false, code: 'TOTP_INVALID' }, { ok: true }]);
    const pending = await prepare(login);
    expect(await pending.submit('000000', noPrompt)).toEqual({ ok: false, code: 'TOTP_INVALID' });
    expect(readSessionSecrets()).toBeNull();

    expect(await pending.submit('123456', noPrompt)).toEqual({ ok: true });
    expect(seen.map((row) => row.code)).toEqual(['000000', '123456']);
    expect(seen[1]?.kTotp).toBe(seen[0]?.kTotp as string);
  });

  /** 先被拒一次验证码，借此拿到握着的那份 seed（提交时从它复制）；此时它必须还在。 */
  async function rejectedOnce(second: () => Promise<LoginNodeResult>) {
    let calls = 0;
    const pending = await prepare(async () => {
      calls += 1;
      return calls === 1 ? { ok: false, code: 'TOTP_INVALID' } : second();
    });
    const seed = encodeBase64url(await derivePasswordSeed('secret', KDF));
    const { slice } = Uint8Array.prototype;
    let held: Uint8Array | null = null;
    const spy = spyOn(Uint8Array.prototype, 'slice').mockImplementation(function (
      this: Uint8Array<ArrayBuffer>,
      ...args: Parameters<typeof slice>
    ) {
      if (!held && this.length === 32 && encodeBase64url(this) === seed) held = this;
      return slice.apply(this, args);
    });
    try {
      await pending.submit('000000', noPrompt);
    } finally {
      spy.mockRestore();
    }
    const kept = held as Uint8Array | null;
    if (!kept) throw new Error('held seed not found');
    expect(encodeBase64url(kept)).toBe(seed);
    return { pending, wiped: () => kept.every((byte) => byte === 0), calls: () => calls };
  }

  test('放弃 / 登录成功 / 凭证被拒 / 网络失败 / 抛异常之后 seed 已清零，不能再试', async () => {
    const outcomes: (() => Promise<LoginNodeResult>)[] = [
      async () => ({ ok: true }),
      async () => ({ ok: false, code: 'INVALID_CREDENTIALS' }),
      async () => ({ ok: false, code: 'NETWORK_ERROR' }),
      () => Promise.reject(new Error('boom')),
    ];
    for (const outcome of outcomes) {
      const { pending, wiped, calls } = await rejectedOnce(outcome);
      await pending.submit('123456', noPrompt).catch(() => null);
      expect(wiped()).toBe(true);
      expect(await pending.submit('123456', noPrompt)).toEqual({
        ok: false,
        code: 'NO_SESSION_KEY',
      });
      expect(calls()).toBe(2);
    }
    const { pending, wiped } = await rejectedOnce(async () => ({ ok: true }));
    pending.discard();
    expect(wiped()).toBe(true);
  });

  test('派生完就不再碰入参：里面的明文密码不会被一直握着', async () => {
    const { proxy, revoke } = Proxy.revocable(
      {
        mode: MODE,
        uid: 'user-1',
        password: 'secret',
        kdfParams: KDF,
        api: {} as AuthApi,
        login: async (): Promise<LoginNodeResult> => ({ ok: true }),
      },
      {}
    );
    const pending = await prepareTotpLogin(proxy);
    revoke();
    expect(await pending.submit('123456', noPrompt)).toEqual({ ok: true });
  });

  test('提交途中放弃：登录成功也不接管会话，原有会话装回', async () => {
    await establishSessionFromSeed(new Uint8Array(32).fill(0x11), {
      uid: 'user-1',
      entryNodeId: MODE.nodeId,
      rootEpoch: 0,
      hasTotp: false,
    });
    const before = getSessionKey();
    const pending: TotpLogin = await prepare(async () => {
      pending.discard();
      return { ok: true };
    });
    await pending.submit('123456', noPrompt);
    expect(getSessionKey()).toBe(before);
  });

  test('登录失败时原有会话原样装回', async () => {
    await establishSessionFromSeed(new Uint8Array(32).fill(0x11), {
      uid: 'user-1',
      entryNodeId: MODE.nodeId,
      rootEpoch: 0,
      hasTotp: false,
    });
    const before = getSessionKey();
    const { login } = scripted([{ ok: false, code: 'TOTP_INVALID' }]);
    const pending = await prepare(login);
    await pending.submit('000000', noPrompt);
    expect(getSessionKey()).toBe(before);
    pending.discard();
  });
});

describe('isTotpRejection', () => {
  test('只有验证码类失败留在对话框里重输', () => {
    for (const code of ['TOTP_INVALID', 'TOTP_REQUIRED', 'TOTP_CODE_REQUIRED']) {
      expect(isTotpRejection(code)).toBe(true);
    }
    for (const code of ['INVALID_CREDENTIALS', 'RATE_LIMITED', 'NETWORK_ERROR', undefined]) {
      expect(isTotpRejection(code)).toBe(false);
    }
  });
});
