// 登录页的纯逻辑：提交前的本地校验、uid 解析、通行密钥登录的编排。

import { loginErrorKeyFromException } from '@/auth/login-errors';
import type { LoginNodeResult } from '@/auth/session-key-types';
import { establishSessionFromPasskey } from '@/auth/session-login';
import type { AuthApi, AuthKdfParamsJson, AuthModeResponse } from '@vibeterm/api-client/auth/index';

export type Phase = 'idle' | 'deriving' | 'passkeyCheck' | 'signingIn' | 'done';

/** 点按钮时的前置判定：返回文案 key 表示不进入 WebAuthn 仪式。 */
export function passkeyBlockReason(
  mode: Pick<AuthModeResponse, 'passkeysForThisOrigin'>
): string | null {
  return mode.passkeysForThisOrigin ? null : 'auth.login.passkeyNotRegistered';
}

/** 「使用通行密钥」的动作：前置判定没过就只回文案 key，绝不发起 WebAuthn 仪式。成功回 null。 */
export async function attemptPasskeyLogin(args: {
  mode: AuthModeResponse;
  uid: string;
  api: AuthApi;
}): Promise<string | null> {
  const blocked = passkeyBlockReason(args.mode);
  if (blocked) return blocked;
  try {
    // credentialId 交给 entry 下发的 allowCredentials 决定。
    await establishSessionFromPasskey({
      uid: args.uid,
      entryNodeId: args.mode.nodeId,
      api: args.api,
    });
    return null;
  } catch (err) {
    return loginErrorKeyFromException(err, 'passkey');
  }
}

export interface PasskeyLoginDeps {
  mode: AuthModeResponse;
  uid: string;
  api: AuthApi;
  /** 会话钥建好之后的最后一步：登录本机或 `?node=` 指定的那台。 */
  finishLogin: () => Promise<LoginNodeResult>;
  setPhase: (phase: Phase) => void;
  /** 只回文案 key，`t()` 留给组件。 */
  onErrorKey: (key: string) => void;
}

/**
 * 通行密钥登录的完整编排。收尾这一步（节点签名、会话钥落盘）同样会抛，必须和仪式
 * 一起裹在同一个 try 里：漏在外面就是一个 unhandled rejection，页面停在「登录中」
 * 且一行错误都没有。
 */
export async function runPasskeyLogin(deps: PasskeyLoginDeps): Promise<LoginNodeResult | null> {
  deps.setPhase('deriving');
  try {
    const errorKey = await attemptPasskeyLogin({ mode: deps.mode, uid: deps.uid, api: deps.api });
    if (errorKey) {
      deps.onErrorKey(errorKey);
      deps.setPhase('idle');
      return null;
    }
    return await deps.finishLogin();
  } catch (err) {
    deps.onErrorKey(loginErrorKeyFromException(err, 'passkey'));
    deps.setPhase('idle');
    return null;
  }
}

// `login.uid` / `delegation.uid` / k_totp 的 HKDF info 用的都是 **user id**，输入框里的是用户名。
// 用户名框没有默认值（`vibeterm relay join` 建出来的账号，用户名就是那串 uid，填进去只会吓人），
// 所以留空是常态：此时按 mode 给的 uid 走。只有确实输了一个**别的**名字才按名字走。
export function resolveLoginUid(
  mode: Pick<AuthModeResponse, 'uid' | 'username'>,
  username: string
): string {
  if (!mode.uid) return username;
  if (!username || !mode.username || mode.username === mode.uid) return mode.uid;
  return username === mode.username ? mode.uid : username;
}

/** 提交前的必填校验：uid 已知时用户名可以留空，密码永远必填。 */
export function missingRequiredCredentials(
  mode: Pick<AuthModeResponse, 'uid'>,
  username: string,
  password: string
): boolean {
  if (!password) return true;
  return !username && !mode.uid;
}

/** 提交前的本地校验结果：过了就把派生密码要用的 KDF 参数一并带出来（省一次收窄）。 */
export type LoginPreflight =
  | { ok: false; errorKey: string }
  | { ok: true; kdfParams: AuthKdfParamsJson };

/** 本地就能判定的失败一律不发请求，只回文案 key。 */
export function loginPreflight(
  mode: Pick<AuthModeResponse, 'uid' | 'kdfParams'>,
  input: { username: string; password: string }
): LoginPreflight {
  if (missingRequiredCredentials(mode, input.username, input.password)) {
    return { ok: false, errorKey: 'auth.login.credentialsRequired' };
  }
  // 「没有主用户」与「密码不对」在界面上必须是同一句：别把账号是否存在漏出去。
  if (!mode.kdfParams) return { ok: false, errorKey: 'auth.errors.invalidCredentials' };
  return { ok: true, kdfParams: mode.kdfParams };
}
