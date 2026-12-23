// 开了两步验证的密码登录：先派生 seed，等用户在对话框里给出验证码再真正登录。
//
// seed 只活在这里返回的闭包里，不进 React state；成功、取消、出错都就地清零，只有验证码被拒时
// 留着，用户重输一次码不必再跑一遍 argon2。

import type { AuthApi, AuthKdfParamsJson, AuthModeResponse } from '@vibeterm/api-client/auth/index';
import { requireRootEpoch } from '@vibeterm/api-client/auth/index';
import { encodeBase64url, rootKeyFromSeed } from '@vibeterm/shared/auth';
import { shouldRunPasskeySecondFactor } from './second-factor';
import { replaceSessionKey } from './session-key-store';
import type { LoginNodeResult } from './session-key-types';
import { derivePasswordSeed, establishSessionFromSeed } from './session-login';

export interface TotpLogin {
  /** 用一个验证码试登一次。结果不是「验证码被拒」（含抛异常）时 seed 已清零，再试只回 `NO_SESSION_KEY`。 */
  submit(code: string, onPasskeyPrompt: () => void): Promise<LoginNodeResult>;
  /** 放弃：清零 seed。可重复调用。 */
  discard(): void;
}

/** 验证码不对 / 过期：换一个码就能继续，不必重输密码。 */
export function isTotpRejection(code: string | undefined | null): boolean {
  return code === 'TOTP_INVALID' || code === 'TOTP_REQUIRED' || code === 'TOTP_CODE_REQUIRED';
}

export interface PrepareTotpLoginInput {
  mode: AuthModeResponse;
  uid: string;
  password: string;
  kdfParams: AuthKdfParamsJson;
  api: AuthApi;
  /** 会话钥建好之后登录目标节点。 */
  login: () => Promise<LoginNodeResult>;
}

/**
 * 派生 seed 并在本地核对根公钥。`/api/auth/mode` 只对有效会话下发 `rootPublicKey`，未登录时核对不了，
 * 交给服务端判断；核对不上时抛 `ROOT_KEY_MISMATCH`，一个请求都不发。
 */
export async function prepareTotpLogin(input: PrepareTotpLoginInput): Promise<TotpLogin> {
  // 返回的闭包只引用这几项，不碰 `input`：对话框开着期间不能让明文密码一直可达。
  const { mode, uid, api, login } = input;
  // rootEpoch 缺失即协议不兼容：按 0 派生 k_totp 会在 rotate 过根钥后把账号远程锁死。
  const rootEpoch = requireRootEpoch(mode);
  let seed: Uint8Array | null = await derivePasswordSeed(input.password, input.kdfParams);
  if (mode.rootPublicKey && rootPublicKeyOf(seed) !== mode.rootPublicKey) {
    seed.fill(0);
    throw Object.assign(new Error('root key mismatch'), { code: 'ROOT_KEY_MISMATCH' });
  }

  const discard = () => {
    seed?.fill(0);
    seed = null;
  };

  return {
    submit: async (code, onPasskeyPrompt) => {
      let retryable = false;
      try {
        // 两阶段替换：没被接受的会话钥与 k_totp 当场清零，原有会话（`?node=` 场景）原样装回。
        const result = await replaceSessionKey(
          async (): Promise<LoginNodeResult> => {
            // 前一次替换还没落定时会先等着，期间可能已经放弃。
            if (!seed) return { ok: false, code: 'NO_SESSION_KEY' };
            // `establishSessionFromSeed()` 会清零传入的数组，给它一份副本。
            await establishSessionFromSeed(seed.slice(), {
              uid,
              entryNodeId: mode.nodeId,
              rootEpoch,
              hasTotp: true,
              totpCode: code,
              passkeySecondFactor: shouldRunPasskeySecondFactor(mode, true),
              api,
              onPasskeyPrompt,
            });
            // 二次验证的仪式期间也可能已经放弃：不再发登录请求。
            if (!seed) return { ok: false, code: 'NO_SESSION_KEY' };
            return await login();
          },
          (value) => value.ok && seed !== null
        );
        retryable = !result.ok && isTotpRejection(result.code);
        return result;
      } finally {
        if (!retryable) discard();
      }
    },
    discard,
  };
}

function rootPublicKeyOf(seed: Uint8Array): string {
  const rootKey = rootKeyFromSeed(seed);
  try {
    return encodeBase64url(rootKey.publicKey);
  } finally {
    rootKey.seed.fill(0);
  }
}
