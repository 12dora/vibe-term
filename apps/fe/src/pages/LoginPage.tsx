// mesh 登录页（设计 §2「登录页体验」 / §4「身份与入口」）。
// standalone（`/api/auth/mode` 返回 `mode:'none'`）下整页不渲染。
//
// 页面上只有：品牌、用户名、密码、登录、用通行密钥登录，外加一行错误。
// 开了两步验证时，验证码在点「登录」、密钥派生完之后由 `TotpLoginDialog` 另问。
// 内部状态（会登录哪些节点、逐台的 fan-out 进度、会话钥怎么用）不出现在界面上；passkey 的
// **注册**入口只在「账号安全」里，这里只有**用 passkey 登录**。
//
// 通行密钥按钮只要当前地址支持（HTTPS / localhost）就一直在——按「本 origin 已注册过」来藏它，
// 等于没人发现得了这个功能；没注册的情况在点击时给出下一步，不可用的地址给一行说明。

import { sameSiteNextPath } from '@/auth/login-next';
import { totpSecondFactorHintKey } from '@/auth/second-factor';
import { useAuthMode } from '@/auth/use-session-key';
import { Brand } from '@/components/brand';
import {
  MASTER_KEY_MISMATCH,
  MasterKeyMismatchNotice,
  useGatewayDegraded,
} from '@/components/master-key-notice';
import type { AuthApi, AuthModeResponse } from '@vibeterm/api-client/auth/index';
import { defaultAuthApi, isWebAuthnAvailable } from '@vibeterm/api-client/auth/index';
import { Button } from '@vibeterm/ui/button';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { AlertTriangle, Fingerprint, Loader2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import type { Phase } from './login/login-rules';
import { TotpLoginDialog } from './login/totp-login-dialog';
import { useLoginFlow } from './login/use-login-flow';

export interface LoginPageProps {
  /** 注入 mode（测试 / 已在外层拉过时用），给了就不再请求 `/api/auth/mode`。 */
  mode?: AuthModeResponse;
  api?: AuthApi;
}

export default function LoginPage({ mode: modeOverride, api = defaultAuthApi }: LoginPageProps) {
  const fetched = useAuthMode(api, { enabled: !modeOverride });
  const mode = modeOverride ?? fetched.mode;
  // `/healthz` 不需要会话：主密钥失配时 mesh 整段停用，登录页往往是用户第一个、
  // 也可能是唯一一个看得到解释的地方，所以三种渲染分支都要带上它。
  const degraded = useGatewayDegraded();
  const notice =
    degraded === MASTER_KEY_MISMATCH ? (
      <MasterKeyMismatchNotice className="w-full max-w-sm" />
    ) : null;

  if (!modeOverride && fetched.loading) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-muted-foreground">
        {notice}
        <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
      </div>
    );
  }

  // standalone 或 mode 拉取失败：不渲染任何登录 UI，降级提示仍然要给。
  if (!mode || mode.mode === 'none') {
    if (!notice) return null;
    return <div className="flex min-h-full items-center justify-center p-4">{notice}</div>;
  }

  return <LoginForm mode={mode} api={api} notice={notice} />;
}

const LOGIN_PAGE_CLASS = 'flex min-h-full flex-col items-center justify-center gap-3 p-4';

interface LoginFormProps {
  mode: AuthModeResponse;
  api: AuthApi;
  /** 主密钥失配提示；正常时为 `null`。 */
  notice: ReactNode;
}

/** 登录按钮在各阶段的文案；`idle` / `done` 都用默认那句。 */
const SUBMIT_LABEL_KEYS: Partial<Record<Phase, string>> = {
  deriving: 'auth.login.deriving',
  passkeyCheck: 'auth.login.passkeySecondFactor',
  signingIn: 'auth.login.signingIn',
};

/** 「使用通行密钥」这一栏渲染成什么：按钮 / 一行不可用说明 / 什么都不给。 */
export type PasskeyAffordance = 'button' | 'unavailable' | 'none';

/**
 * 按钮**不**依赖本 origin 是否已注册过通行密钥——藏起来等于没人发现得了这个功能。
 * 浏览器压根不支持 WebAuthn 时才整栏不出现，说明「需要 HTTPS」只会让人更糊涂。
 */
export function passkeyAffordance(
  mode: Pick<AuthModeResponse, 'passkeyAvailable'>,
  webauthnSupported: boolean = isWebAuthnAvailable()
): PasskeyAffordance {
  if (!webauthnSupported) return 'none';
  return mode.passkeyAvailable ? 'button' : 'unavailable';
}

/**
 * 别的地址有通行密钥、这个地址没有：二次验证在这里不会触发（服务端同样按 origin 判定），
 * 但用户该知道登录之后要为这个地址补一把，否则这个入口一直只有密码把关。
 */
export function passkeyOtherOriginHint(
  mode: Pick<AuthModeResponse, 'passkeysForThisOrigin' | 'passkeysRegisteredElsewhere'>
): string | null {
  if (mode.passkeysForThisOrigin) return null;
  return mode.passkeysRegisteredElsewhere ? 'auth.login.passkeyOtherOriginHint' : null;
}

function PasskeyRow({
  affordance,
  busy,
  onClick,
}: {
  affordance: PasskeyAffordance;
  busy: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  if (affordance === 'none') return null;
  if (affordance === 'unavailable') {
    return (
      <p className="text-xs text-muted-foreground" data-testid="login-passkey-unavailable">
        {t('auth.login.passkeyUnavailable')}
      </p>
    );
  }
  return (
    <Button
      type="button"
      variant="outline"
      disabled={busy}
      data-testid="login-passkey"
      onClick={onClick}
    >
      <Fingerprint />
      {t('auth.login.usePasskey')}
    </Button>
  );
}

function useNavigateWhenDone(phase: Phase, nextPath: string): void {
  const navigate = useNavigate();
  useEffect(() => {
    if (phase === 'done') {
      navigate(nextPath, { replace: true });
    }
  }, [phase, navigate, nextPath]);
}

function LoginForm({ mode, api, notice }: LoginFormProps) {
  const { t } = useTranslation();
  const [params] = useSearchParams();

  const nextPath = sameSiteNextPath(params.get('next'));
  /** `?node=` 是「去登录这一台」的显式入口（多半来自「登录此节点」按钮），必须等它完成。 */
  const targetNode = params.get('node');

  // 永远不预填：mesh 里 `username` 可能就是那串 uid（join 时按 key-log 创世 uid 建的账号）。
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, phase, error, totp, submitPassword, submitPasskey } = useLoginFlow({
    mode,
    api,
    targetNode,
    username,
    password,
    clearPassword: () => setPassword(''),
  });

  const submitRef = useRef<HTMLButtonElement>(null);
  const affordance = passkeyAffordance(mode);
  const otherOriginHint = passkeyOtherOriginHint(mode);
  const submitLabel = t(SUBMIT_LABEL_KEYS[phase] ?? 'auth.login.submit');

  useNavigateWhenDone(phase, nextPath);

  return (
    <div className={LOGIN_PAGE_CLASS} data-testid="login-page">
      {notice}
      <form
        className="vibeterm-reveal flex w-full max-w-sm flex-col gap-4 rounded-xl border border-border bg-background p-6"
        onSubmit={(event) => {
          event.preventDefault();
          submitPassword();
        }}
      >
        <Brand className="justify-center" />

        <FormField label={t('auth.login.username')}>
          <Input
            id="login-username"
            value={username}
            autoComplete="username"
            data-testid="login-username"
            onChange={(event) => setUsername(event.target.value)}
          />
        </FormField>

        <FormField label={t('auth.login.password')}>
          <Input
            id="login-password"
            type="password"
            value={password}
            autoComplete="current-password"
            data-testid="login-password"
            onChange={(event) => setPassword(event.target.value)}
          />
        </FormField>

        {/* 播报节点必须**一直挂着**：`empty:hidden` 会把它从可访问性树里摘掉，
            读屏拿不到「内容变了」这件事，播报就时灵时不灵。所以这里拆成两半——
            常驻的 sr-only live region 负责播报（absolute 定位，不占 flex gap），
            可见的报错块照旧条件渲染。 */}
        <output className="sr-only" aria-live="polite">
          {error ?? ''}
        </output>
        {error ? (
          <p
            className="vibeterm-fade flex items-start gap-1.5 text-sm text-destructive"
            data-testid="login-error"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>{error}</span>
          </p>
        ) : null}

        {otherOriginHint ? (
          <p className="text-xs text-muted-foreground" data-testid="login-passkey-other-origin">
            {t(otherOriginHint)}
          </p>
        ) : null}

        <Button ref={submitRef} type="submit" disabled={busy} data-testid="login-submit">
          {busy ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : null}
          {submitLabel}
        </Button>

        <PasskeyRow affordance={affordance} busy={busy} onClick={submitPasskey} />
      </form>
      <TotpLoginDialog
        {...totp}
        busy={busy}
        submitLabel={submitLabel}
        returnFocus={submitRef}
        hintKey={totpSecondFactorHintKey(mode)}
      />
    </div>
  );
}

export const PageTitle = () => {
  const { t } = useTranslation();
  return <>{t('auth.login.title')}</>;
};
