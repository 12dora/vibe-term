// 登录页的两步验证对话框：输满 6 位自动提交，验证码被拒时留在框内重输。

import { Button } from '@vibeterm/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@vibeterm/ui/dialog';
import { OtpInput } from '@vibeterm/ui/otp-input';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { type FormEvent, type RefObject, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const CODE_LENGTH = 6;
const HINT_ID = 'login-totp-hint';

export interface TotpLoginDialogProps {
  open: boolean;
  busy: boolean;
  /** 提交按钮在当前阶段的文案。 */
  submitLabel: string;
  /** 上一次提交被拒的原因；每次被拒都是新对象，输入框据此清空并重新聚焦。 */
  rejection: { text: string } | null;
  /** 非空时补一行说明（验证码可以代替通行密钥）。 */
  hintKey: string | null;
  onSubmit: (code: string) => void;
  onCancel: () => void;
  /** 关闭后焦点回到这里（「登录」按钮）：派生期间它被禁用，默认归位会落空。 */
  returnFocus: RefObject<HTMLButtonElement | null>;
}

export function TotpLoginDialog(props: TotpLoginDialogProps) {
  const otpRef = useRef<HTMLFieldSetElement>(null);
  return (
    <Dialog
      open={props.open}
      busy={props.busy}
      // 点遮罩不算取消：误点一下就得重新派生密钥。Escape 仍然关。
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        // 触屏上 Base UI 默认聚焦弹层本身，这里要直接落到第一格。
        initialFocus={() => firstDigit(otpRef) ?? true}
        finalFocus={props.returnFocus}
        data-testid="login-totp-dialog"
      >
        <TotpLoginFields {...props} otpRef={otpRef} />
      </DialogContent>
    </Dialog>
  );
}

function firstDigit(otpRef: RefObject<HTMLFieldSetElement | null>): HTMLInputElement | null {
  return otpRef.current?.querySelector('input') ?? null;
}

/** 表单本体；须渲染在 Dialog 里（标题与说明登记给外层弹窗做无障碍名称）。 */
export function TotpLoginFields({
  busy,
  submitLabel,
  rejection,
  hintKey,
  onSubmit,
  onCancel,
  otpRef,
}: Omit<TotpLoginDialogProps, 'returnFocus'> & { otpRef: RefObject<HTMLFieldSetElement | null> }) {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const [incomplete, setIncomplete] = useState(false);

  useEffect(() => {
    // 忙碌期间输入框不可用，聚焦要等它恢复。
    if (!rejection || busy) return;
    setCode('');
    firstDigit(otpRef)?.focus();
  }, [rejection, busy, otpRef]);

  const submit = (value: string) => {
    if (busy) return;
    setIncomplete(value.length !== CODE_LENGTH);
    if (value.length === CODE_LENGTH) onSubmit(value);
  };

  const error = incomplete ? t('auth.login.totpRequired') : busy ? '' : (rejection?.text ?? '');

  return (
    <form
      className="grid gap-4"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        submit(code);
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('auth.login.totpTitle')}</DialogTitle>
        <DialogDescription>{t('auth.security.totpConfirmHint')}</DialogDescription>
      </DialogHeader>
      <OtpInput
        ref={otpRef}
        value={code}
        disabled={busy}
        onChange={(next) => {
          setCode(next);
          setIncomplete(false);
          if (next.length === CODE_LENGTH) submit(next);
        }}
        aria-label={t('auth.login.totp')}
        aria-describedby={hintKey ? HINT_ID : undefined}
        digitLabel={(index, length) => t('auth.totpDigit', { index: index + 1, total: length })}
        data-testid="login-totp"
      />
      {hintKey ? <TotpHint text={t(hintKey)} /> : null}
      <TotpError text={error} />
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
          data-testid="login-totp-cancel"
        >
          {t('common.cancel')}
        </Button>
        <Button type="submit" disabled={busy} data-testid="login-totp-submit">
          {busy ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : null}
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

function TotpHint({ text }: { text: string }) {
  return (
    <p className="text-xs text-muted-foreground" id={HINT_ID} data-testid="login-totp-hint">
      {text}
    </p>
  );
}

function TotpError({ text }: { text: string }) {
  return (
    <>
      {/* 播报节点常驻，可见的报错块另外条件渲染（与登录页同一做法）。 */}
      <output className="sr-only" aria-live="polite">
        {text}
      </output>
      {text ? (
        <p
          className="vibeterm-fade flex items-start gap-1.5 text-sm text-destructive"
          data-testid="login-totp-error"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{text}</span>
        </p>
      ) : null}
    </>
  );
}
