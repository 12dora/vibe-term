// 凭据对话框的渲染面：密码 / passkey 两条路径的表单，以及它挂在哪。
//
// 取签名者的流程与复用窗口在 ./credential-prompt，本文件只负责这一屏。

import type { PasskeySummary } from '@vibeterm/api-client/auth/index';
import { Button } from '@vibeterm/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@vibeterm/ui/dialog';
import { Input } from '@vibeterm/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@vibeterm/ui/select';
import { Fingerprint, KeyRound, Loader2 } from 'lucide-react';
import { type RefObject, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CredentialChoice, CredentialPurpose } from './credential-prompt';

export interface CredentialPromptDialogProps {
  purpose: CredentialPurpose;
  /** 已按 origin 过滤过的可用凭证；为空则只渲染密码路径。 */
  passkeys: PasskeySummary[];
  /** 本次操作 passkey 要验证几次；为 2 时在 passkey 选项旁事先说明。 */
  passkeyCeremonies?: number;
  /** 只收账户密码：不渲染 passkey 选项，并换一行说明原因。 */
  passwordOnly?: boolean;
  busy: boolean;
  error: string | null;
  onSubmit: (choice: CredentialChoice) => void;
  onCancel: () => void;
}

/**
 * 凭据框：一个普通的 Dialog，可能开在侧栏 Sheet（账号安全）里，也可能开在 AlertDialog
 * （离开中继）之上。焦点接管、Escape、关闭后焦点归位由 Base UI 负责；后挂载的 portal
 * 排在 body 末尾，天然盖在先开的弹层上面。
 */
export function CredentialPromptDialog(props: CredentialPromptDialogProps) {
  const passwordRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      open
      busy={props.busy}
      // 点遮罩不算取消：密码输到一半误点一下就得从头再来。Escape 仍然关（转成取消）。
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={passwordRef}
        data-testid="credential-prompt"
      >
        <CredentialPromptFields {...props} passwordRef={passwordRef} />
      </DialogContent>
    </Dialog>
  );
}

/** 表单本体；须渲染在 Dialog 里（标题与说明登记给外层弹窗做无障碍名称）。 */
export function CredentialPromptFields({
  purpose,
  passkeys,
  passkeyCeremonies,
  passwordOnly,
  busy,
  error,
  onSubmit,
  onCancel,
  passwordRef,
}: CredentialPromptDialogProps & {
  passwordRef?: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [credentialId, setCredentialId] = useState(passkeys[0]?.credential_id ?? '');

  const usable = passwordOnly ? [] : passkeys;
  const selected = usable.find((row) => row.credential_id === credentialId) ?? usable[0];

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('auth.credential.title')}</DialogTitle>
        <DialogDescription data-testid="credential-prompt-purpose">
          {t(`auth.credential.purpose.${purpose}`)}
        </DialogDescription>
      </DialogHeader>
      <p className="text-xs text-muted-foreground" data-testid="credential-prompt-hint">
        {t(passwordOnly ? 'auth.credential.passwordOnlyRelay' : 'auth.credential.hint')}
      </p>

      <Input
        ref={passwordRef}
        type="password"
        autoComplete="current-password"
        placeholder={t('auth.security.currentPassword')}
        value={password}
        data-testid="credential-prompt-password"
        onChange={(event) => setPassword(event.target.value)}
      />

      <CredentialError error={error} />

      <PasskeyExtras
        passkeys={usable}
        selected={selected}
        onSelect={setCredentialId}
        ceremonies={passkeyCeremonies}
      />

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
          data-testid="credential-prompt-cancel"
        >
          {t('common.cancel')}
        </Button>
        {selected ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onSubmit({ kind: 'passkey', credentialId: selected.credential_id })}
            data-testid="credential-prompt-passkey"
          >
            <Fingerprint />
            {t('auth.credential.usePasskey')}
          </Button>
        ) : null}
        <Button
          type="button"
          disabled={busy || !password}
          onClick={() => onSubmit({ kind: 'password', password })}
          data-testid="credential-prompt-submit"
        >
          {busy ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <KeyRound />}
          {t('auth.credential.usePassword')}
        </Button>
      </DialogFooter>
    </>
  );
}

function CredentialError({ error }: { error: string | null }) {
  const { t } = useTranslation();
  const text = error ? t(error, { defaultValue: error }) : '';
  return (
    <>
      {/* 播报节点常驻：`empty:hidden` 会把它从可访问性树里摘掉，播报会时灵时不灵。
          sr-only 是 absolute 定位，空着也不占间距；可见的报错块另外条件渲染。 */}
      <output className="sr-only" aria-live="polite">
        {text}
      </output>
      {error ? (
        <p className="vibeterm-fade text-xs text-destructive" data-testid="credential-prompt-error">
          {text}
        </p>
      ) : null}
    </>
  );
}

/** passkey 路径的附加信息：要验证两次时的说明，以及多把凭证时的选择器。 */
function PasskeyExtras({
  passkeys,
  selected,
  onSelect,
  ceremonies,
}: {
  passkeys: PasskeySummary[];
  selected: PasskeySummary | undefined;
  onSelect: (credentialId: string) => void;
  ceremonies?: number;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  if (!selected) return null;
  return (
    <>
      {ceremonies === 2 ? (
        <p className="text-xs text-muted-foreground" data-testid="credential-prompt-passkey-twice">
          {t('auth.credential.passkeyTwice')}
        </p>
      ) : null}
      {passkeys.length > 1 ? (
        <div className="flex flex-col gap-1">
          <span id={labelId} className="text-xs text-muted-foreground">
            {t('auth.credential.passkeySelect')}
          </span>
          <Select value={selected.credential_id} onValueChange={(next) => next && onSelect(next)}>
            <SelectTrigger
              className="w-full"
              aria-labelledby={labelId}
              data-testid="credential-prompt-passkey-select"
            >
              <SelectValue>{passkeyLabel(selected)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {passkeys.map((row) => (
                <SelectItem key={row.credential_id} value={row.credential_id}>
                  {passkeyLabel(row)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </>
  );
}

function passkeyLabel(row: PasskeySummary): string {
  return row.name || row.credential_id;
}
