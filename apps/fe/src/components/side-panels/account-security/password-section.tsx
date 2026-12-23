import type { AuthApi } from '@vibeterm/api-client/auth/index';
import { errorMessage } from '@vibeterm/shared';
import { Button } from '@vibeterm/ui/button';
import { Checkbox } from '@vibeterm/ui/checkbox';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { Notice } from '@vibeterm/ui/notice';
import { OtpInput } from '@vibeterm/ui/otp-input';
import { KeyRound, Loader2 } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { passwordInputError, submitPasswordChange } from '../account-security-password';
import { Feedback, Section } from './section';
import type { ResolvedMode, SecurityActionFeedback } from './types';

function PasswordFields({
  oldPassword,
  newPassword,
  confirm,
  onOldPassword,
  onNewPassword,
  onConfirm,
}: {
  oldPassword: string;
  newPassword: string;
  confirm: string;
  onOldPassword: (value: string) => void;
  onNewPassword: (value: string) => void;
  onConfirm: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <FormField label={t('auth.security.currentPassword')}>
        <Input
          type="password"
          autoComplete="current-password"
          value={oldPassword}
          data-testid="security-old-password"
          onChange={(event) => onOldPassword(event.target.value)}
        />
      </FormField>
      <FormField
        label={t('auth.security.newPassword')}
        hint={
          <span data-testid="security-new-password-hint">{t('auth.security.newPasswordHint')}</span>
        }
      >
        <Input
          type="password"
          autoComplete="new-password"
          value={newPassword}
          data-testid="security-new-password"
          onChange={(event) => onNewPassword(event.target.value)}
        />
      </FormField>
      <FormField label={t('auth.security.confirmPassword')}>
        <Input
          type="password"
          autoComplete="new-password"
          value={confirm}
          data-testid="security-confirm-password"
          onChange={(event) => onConfirm(event.target.value)}
        />
      </FormField>
    </>
  );
}

/** 改密会让所有会话失效，静默重新登录一次 entry；开了 TOTP 就得当场给一个码，留空则回登录页。 */
function ReloginCodeField({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-muted-foreground">{t('auth.security.reloginTotpHint')}</p>
      <OtpInput
        value={value}
        onChange={onChange}
        digitLabel={(index, length) => t('auth.totpDigit', { index: index + 1, total: length })}
        data-testid="security-relogin-code"
      />
    </div>
  );
}

/** 全量重置的开关与它的破坏性警告：勾上之前不摆警告，免得常规改密被误读成会清空一切。 */
function FullResetOption({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <label className="flex items-start gap-2 text-xs" htmlFor="security-full-reset">
        <Checkbox
          id="security-full-reset"
          checked={checked}
          onCheckedChange={(next) => onChange(next === true)}
          data-testid="security-full-reset"
        />
        <span className="flex flex-col gap-0.5">
          {t('auth.security.fullReset')}
          <span className="text-muted-foreground">{t('auth.security.fullResetHint')}</span>
        </span>
      </label>
      {checked ? (
        <Notice tone="error" testId="password-warning">
          {t('auth.security.changePasswordWarning')}
        </Notice>
      ) : null}
    </>
  );
}

function ChangePasswordButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex sm:justify-end">
      <Button
        type="button"
        className="w-full sm:w-auto"
        disabled={busy}
        onClick={onClick}
        data-testid="security-change-password"
      >
        {busy ? <Loader2 className="animate-spin" /> : <KeyRound />}
        {t('auth.security.changePassword')}
      </Button>
    </div>
  );
}

/** 单独导出供测试静态渲染：`initialFullReset` 只用来摆出勾选后的形态。 */
export function PasswordSection({
  mode,
  api,
  uid,
  onDone,
  feedback,
  publishFeedback,
  initialFullReset = false,
}: {
  mode: ResolvedMode;
  api: AuthApi;
  uid: string;
  onDone: () => void;
  feedback: SecurityActionFeedback | null;
  publishFeedback: (next: SecurityActionFeedback | null) => void;
  initialFullReset?: boolean;
}) {
  const { t } = useTranslation();
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [fullReset, setFullReset] = useState(initialFullReset);
  const [totpCode, setTotpCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ownFeedback = feedback?.section === 'password' ? feedback : null;
  const totpEnabled = Boolean(mode.totpEnabled);

  const submit = useCallback(async () => {
    setError(null);
    publishFeedback(null);
    const invalid = passwordInputError(t, { oldPassword, newPassword, confirm }, mode.username);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    try {
      const outcome = await submitPasswordChange({
        api,
        uid,
        nodeId: mode.nodeId,
        kdfParams: mode.kdfParams,
        oldPassword,
        newPassword,
        fullReset,
        totpEnabled,
        totpCode,
        t,
      });
      if (outcome.tone === 'error') {
        setError(outcome.text);
        return;
      }
      setOldPassword('');
      setNewPassword('');
      setConfirm('');
      setTotpCode('');
      // 先发反馈再 `onDone()`：后者会触发一次 mode 刷新，本地 state 存不住这行字。
      publishFeedback({ ...outcome, section: 'password' });
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [
    api,
    confirm,
    fullReset,
    mode.kdfParams,
    mode.nodeId,
    mode.username,
    newPassword,
    oldPassword,
    onDone,
    publishFeedback,
    t,
    totpCode,
    totpEnabled,
    uid,
  ]);

  return (
    <Section title={t('auth.security.changePassword')}>
      <PasswordFields
        oldPassword={oldPassword}
        newPassword={newPassword}
        confirm={confirm}
        onOldPassword={setOldPassword}
        onNewPassword={setNewPassword}
        onConfirm={setConfirm}
      />
      <p className="text-xs text-muted-foreground" data-testid="password-signout-hint">
        {t('auth.security.changePasswordHint')}
      </p>
      {totpEnabled && !fullReset ? (
        <ReloginCodeField value={totpCode} onChange={setTotpCode} />
      ) : null}
      <FullResetOption checked={fullReset} onChange={setFullReset} />
      {error ? <Feedback tone="error" text={error} /> : null}
      {ownFeedback ? <Feedback tone={ownFeedback.tone} text={ownFeedback.text} /> : null}
      <ChangePasswordButton busy={busy} onClick={() => void submit()} />
    </Section>
  );
}
