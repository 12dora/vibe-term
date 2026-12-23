// 两步验证登录：seed 的去留、本地核对根公钥，以及验证码被拒后不重新派生就能再试。

import { afterEach, describe, expect, test } from 'bun:test';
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

  test('放弃 / 登录成功 / 凭证被拒 / 抛异常之后 seed 都已清零', async () => {
    const zeroed = async (
      run: (pending: TotpLogin) => Promise<unknown>,
      first: LoginNodeResult
    ) => {
      const { login, seen } = scripted([first, { ok: false, code: 'TOTP_INVALID' }]);
      const pending = await prepare(login);
      await run(pending);
      await pending.submit('111111', noPrompt);
      return seen.at(-1)?.kTotp;
    };
    // 用全零 seed 派生出来的 k_totp 作参照：清零之后再试，用的就是它。
    const reference = scripted([{ ok: true }]);
    await establishSessionFromSeed(new Uint8Array(32), {
      uid: 'user-1',
      entryNodeId: MODE.nodeId,
      rootEpoch: 0,
      hasTotp: true,
    });
    await reference.login();
    const zeroKey = reference.seen[0]?.kTotp as string;

    const submit = (pending: TotpLogin) => pending.submit('123456', noPrompt);
    expect(await zeroed(submit, { ok: true })).toBe(zeroKey);
    expect(await zeroed(submit, { ok: false, code: 'INVALID_CREDENTIALS' })).toBe(zeroKey);
    expect(await zeroed(submit, { ok: false, code: 'NETWORK_ERROR' })).toBe(zeroKey);
    // 验证码被拒是唯一保留 seed 的情形。
    expect(await zeroed(submit, { ok: false, code: 'TOTP_INVALID' })).not.toBe(zeroKey);

    const discarded = scripted([{ ok: false, code: 'TOTP_INVALID' }]);
    const pending = await prepare(discarded.login);
    pending.discard();
    await pending.submit('111111', noPrompt);
    expect(discarded.seen[0]?.kTotp).toBe(zeroKey);

    let calls = 0;
    const thrown = scripted([{ ok: false, code: 'TOTP_INVALID' }]);
    const failing = await prepare(async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return thrown.login();
    });
    await expect(failing.submit('123456', noPrompt)).rejects.toThrow('boom');
    await failing.submit('111111', noPrompt);
    expect(thrown.seen[0]?.kTotp).toBe(zeroKey);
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
