// 登录页的动作编排：密码登录（开了两步验证时先停在对话框里要码）与通行密钥登录。

import { isCredentialFailure } from '@/auth/login-errors';
import { loginFailureMessage } from '@/auth/login-throttle';
import { clearLocalDeviceCaches } from '@/auth/logout-local-caches';
import { shouldRunPasskeySecondFactor } from '@/auth/second-factor';
import { clearSessionKey, clearTotpCode, ensureNodeLogin } from '@/auth/session-key-store';
import type { LoginNodeResult } from '@/auth/session-key-types';
import { establishSessionFromPassword, loginSelf } from '@/auth/session-login';
import { type TotpLogin, isTotpRejection, prepareTotpLogin } from '@/auth/totp-login';
import type { AuthApi, AuthModeResponse } from '@vibeterm/api-client/auth/index';
import { requireRootEpoch } from '@vibeterm/api-client/auth/index';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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

/** 忙碌态、阶段与页面上那行错误，外加一次登录结果的收尾。 */
function useLoginStatus(mode: AuthModeResponse) {
  const { t } = useTranslation();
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
    // 凭证本身不可用才丢钥；网络错误留着钥，用户重试即可。
    // 等盘上那份删干净再放用户重试：中途刷新不该把作废的会话钥恢复回来。
    // 顺带清掉按 node 落盘的拓扑与设备快照：换账号后不该还画着上一个账号的设备名。
    if (isCredentialFailure(result.code)) {
      await clearSessionKey();
      clearLocalDeviceCaches();
    }
    setError(messageOf(result, method));
    setPhase('idle');
  };

  return {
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
function usePendingTotpLogin() {
  const pending = useRef<TotpLogin | null>(null);
  const mounted = useRef(false);
  const discard = useCallback(() => {
    pending.current?.discard();
    pending.current = null;
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      discard();
    };
  }, [discard]);
  const hold = (login: TotpLogin): boolean => {
    if (mounted.current) pending.current = login;
    else login.discard();
    return mounted.current;
  };
  return { pending, hold, discard };
}

/** 两步验证这一步：对话框的开合、验证码被拒后的重试，以及 seed 的去留。 */
function useTotpStep(status: ReturnType<typeof useLoginStatus>, clearPassword: () => void) {
  const { pending, hold, discard } = usePendingTotpLogin();
  const [open, setOpen] = useState(false);
  const [rejection, setRejection] = useState<{ text: string } | null>(null);

  const finish = async (login: TotpLogin, code: string) => {
    const result = await login.submit(code, () => status.setPhase('passkeyCheck'));
    if (!result.ok && isTotpRejection(result.code)) {
      setRejection({ text: status.messageOf(result, 'password') });
      status.setPhase('idle');
      return;
    }
    setOpen(false);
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
        void status.run(() =>
          finish(login, code).catch((err) => {
            setOpen(false);
            throw err;
          })
        );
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
async function loginToTarget(targetNode: string | null, api: AuthApi): Promise<LoginNodeResult> {
  if (!targetNode) return loginSelf({ api, allowPasskeyPrompt: true });
  const result = await ensureNodeLogin(targetNode, { api, allowPasskeyPrompt: true });
  clearTotpCode();
  return result;
}

export function useLoginFlow(input: LoginFlowInput) {
  const { mode, api, targetNode, username, password, clearPassword } = input;
  const status = useLoginStatus(mode);
  const totpStep = useTotpStep(status, clearPassword);

  const loginTarget = () => {
    status.setPhase('signingIn');
    return loginToTarget(targetNode, api);
  };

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
      await status.settle(await loginTarget(), 'password');
    });
  };

  const submitPasskey = () => {
    if (status.busy) return;
    // 这个 origin 一个通行密钥都没有：直接给出下一步，别把用户丢进注定失败的系统弹窗。
    const blocked = passkeyBlockReason(mode);
    status.setErrorKey(blocked);
    if (blocked) return;
    void status.run(() =>
      runPasskeyLogin({
        mode,
        uid: resolveLoginUid(mode, username),
        api,
        finishLogin: async (method) => status.settle(await loginTarget(), method),
        setPhase: status.setPhase,
        onErrorKey: status.setErrorKey,
      })
    );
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
