// 登录页的动作编排：密码登录（开了两步验证时先停在对话框里要码）与通行密钥登录。

import { isCredentialFailure } from '@/auth/login-errors';
import { loginFailureMessage } from '@/auth/login-throttle';
import { shouldRunPasskeySecondFactor } from '@/auth/second-factor';
import { clearTotpCode, ensureNodeLogin } from '@/auth/session-key-store';
import type { LoginNodeResult } from '@/auth/session-key-types';
import { establishSessionFromPassword, loginSelf } from '@/auth/session-login';
import { type TotpLogin, isTotpRejection, prepareTotpLogin } from '@/auth/totp-login';
import type { AuthApi, AuthModeResponse } from '@vibeterm/api-client/auth/index';
import { requireRootEpoch } from '@vibeterm/api-client/auth/index';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { attemptLogin, clearRejectedSession } from './login-attempt';
import {
  type Phase,
  loginPreflight,
  passkeyBlockReason,
  resolveLoginUid,
  runPasskeyLogin,
} from './login-rules';

export interface LoginFlowInput {
  mode: AuthModeResponse;
  api: AuthApi;
  /** `?node=` 指定的那台；缺省登录本机。 */
  targetNode: string | null;
  username: string;
  password: string;
  clearPassword: () => void;
}

/** 登录页挂着期间有效、离开即中止的 signal。 */
function usePageSignal(): () => AbortSignal {
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const own = new AbortController();
    controller.current = own;
    return () => own.abort();
  }, []);
  return useCallback(() => controller.current?.signal ?? AbortSignal.abort(), []);
}

/** 忙碌态、阶段与页面上那行错误，外加一次登录结果的收尾。 */
function useLoginStatus(mode: AuthModeResponse, targetNode: string | null) {
  const { t } = useTranslation();
  const pageSignal = usePageSignal();
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);

  const messageOf = (source: unknown, method: 'password' | 'passkey') =>
    loginFailureMessage(t, source, method, mode);

  /** 跑一段登录动作；抛出来的异常落成页面上那行错误。 */
  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    try {
      await step();
    } catch (err) {
      setError(messageOf(err, 'password'));
      setPhase('idle');
    } finally {
      setBusy(false);
    }
  };

  const settle = async (result: LoginNodeResult, method: 'password' | 'passkey') => {
    if (result.ok) {
      setPhase('done');
      return;
    }
    await clearRejectedSession(result.code, targetNode, pageSignal());
    setError(messageOf(result, method));
    setPhase('idle');
  };

  return {
    pageSignal,
    busy,
    phase,
    error,
    setPhase,
    setErrorKey: (key: string | null) => setError(key && t(key)),
    messageOf,
    run,
    settle,
  };
}

/** 等验证码的那次登录：只放 ref（里面握着 seed），离开页面即清零；派生期间离开的也不留。 */
function usePendingTotpLogin(pageSignal: () => AbortSignal) {
  const pending = useRef<TotpLogin | null>(null);
  const discard = useCallback(() => {
    pending.current?.discard();
    pending.current = null;
  }, []);
  useEffect(() => discard, [discard]);
  const hold = (login: TotpLogin): boolean => {
    if (pageSignal().aborted) login.discard();
    else pending.current = login;
    return pending.current === login;
  };
  return { pending, hold, discard };
}

/** 两步验证这一步：对话框的开合、验证码被拒后的重试，以及 seed 的去留。 */
function useTotpStep(status: ReturnType<typeof useLoginStatus>, clearPassword: () => void) {
  const { pending, hold, discard } = usePendingTotpLogin(status.pageSignal);
  const [open, setOpen] = useState(false);
  const [rejection, setRejection] = useState<{ text: string } | null>(null);

  const finish = async (login: TotpLogin, code: string) => {
    const result = await login.submit(code, () => status.setPhase('passkeyCheck'));
    if (!result.ok && isTotpRejection(result.code)) {
      setRejection({ text: status.messageOf(result, 'password') });
      status.setPhase('idle');
      return;
    }
    discard();
    if (result.ok || isCredentialFailure(result.code)) clearPassword();
    await status.settle(result, 'password');
  };

  return {
    ask: (login: TotpLogin) => {
      status.setPhase('idle');
      if (!hold(login)) return;
      setRejection(null);
      setOpen(true);
    },
    dialog: {
      open,
      rejection,
      onSubmit: (code: string) => {
        const login = pending.current;
        if (status.busy || !login) return;
        status.setPhase('signingIn');
        // 等忙碌态结束再关：关闭时焦点要回到「登录」按钮，禁用着的按钮接不住。
        void status
          .run(() =>
            finish(login, code).catch((err) => {
              discard();
              throw err;
            })
          )
          .then(() => {
            if (!pending.current) setOpen(false);
          });
      },
      onCancel: () => {
        discard();
        setOpen(false);
      },
    },
  };
}

/**
 * 会话钥已经建好之后登录目标节点。
 *
 * 没有 `?node=` 时**只登录本机**：成功即跳转，其余节点等用户真的要用它时由
 * `ensureNodeLogin()` 静默登录（`/n/:id` 路由或侧边栏展开）。
 */
async function loginToTarget(
  targetNode: string | null,
  api: AuthApi,
  signal: AbortSignal
): Promise<LoginNodeResult> {
  const opts = { api, allowPasskeyPrompt: true, signal };
  if (!targetNode) return loginSelf(opts);
  const result = await ensureNodeLogin(targetNode, opts);
  clearTotpCode();
  return result;
}

/** 单独成函数：等验证码期间它一直被握着，不能连带握住表单作用域里的明文密码。 */
function targetLogin(
  pageSignal: () => AbortSignal,
  setPhase: (phase: Phase) => void,
  targetNode: string | null,
  api: AuthApi
): () => Promise<LoginNodeResult> {
  return async () => {
    const signal = pageSignal();
    if (signal.aborted) return { ok: false, code: 'NO_SESSION_KEY' };
    setPhase('signingIn');
    return loginToTarget(targetNode, api, signal);
  };
}

export function useLoginFlow(input: LoginFlowInput) {
  const { mode, api, targetNode, username, password, clearPassword } = input;
  const status = useLoginStatus(mode, targetNode);
  const totpStep = useTotpStep(status, clearPassword);

  const loginTarget = targetLogin(status.pageSignal, status.setPhase, targetNode, api);

  const submitPassword = () => {
    if (status.busy) return;
    status.setErrorKey(null);
    const preflight = loginPreflight(mode, { username, password });
    if (!preflight.ok) {
      status.setErrorKey(preflight.errorKey);
      return;
    }
    status.setPhase('deriving');
    const credentials = {
      password,
      kdfParams: preflight.kdfParams,
      uid: resolveLoginUid(mode, username),
      api,
    };
    void status.run(async () => {
      if (mode.totpEnabled) {
        totpStep.ask(await prepareTotpLogin({ ...credentials, mode, login: loginTarget }));
        return;
      }
      const result = await attemptLogin(status.pageSignal(), async () => {
        await establishSessionFromPassword({
          ...credentials,
          entryNodeId: mode.nodeId,
          // rootEpoch 缺失即协议不兼容，不能按 0 往下走。
          rootEpoch: requireRootEpoch(mode),
          hasTotp: false,
          // 本 origin 有通行密钥就要再过一次断言。
          passkeySecondFactor: shouldRunPasskeySecondFactor(mode, false),
          onPasskeyPrompt: () => status.setPhase('passkeyCheck'),
        });
        // 密码用完即清，不留在 React state 里。
        clearPassword();
        return loginTarget();
      });
      if (result) await status.settle(result, 'password');
    });
  };

  const submitPasskey = () => {
    if (status.busy) return;
    // 这个 origin 一个通行密钥都没有：直接给出下一步，别把用户丢进注定失败的系统弹窗。
    const blocked = passkeyBlockReason(mode);
    status.setErrorKey(blocked);
    if (blocked) return;
    void status.run(async () => {
      // 仪式没做成（取消等）时为 null，文案已由 `runPasskeyLogin()` 给出。
      const result = await attemptLogin(status.pageSignal(), () =>
        runPasskeyLogin({
          mode,
          uid: resolveLoginUid(mode, username),
          api,
          finishLogin: loginTarget,
          setPhase: status.setPhase,
          onErrorKey: status.setErrorKey,
        })
      );
      if (result) await status.settle(result, 'passkey');
    });
  };

  return {
    busy: status.busy,
    phase: status.phase,
    error: status.error,
    totp: totpStep.dialog,
    submitPassword,
    submitPasskey,
  };
}
