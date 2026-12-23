// 改接入口令：设新口令或清除口令，并二选一决定现有租户是踢是留。
//
// 默认「保留」——改口令多数时候只是换一把新的，不该顺手把在线租户全踢下线。

import { PasswordFieldWithGenerate } from '@/components/forms/password-field-with-generate';
import type { RelayPasswordRequest } from '@vibeterm/api-client/relay/admin-api';
import { Button } from '@vibeterm/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@vibeterm/ui/dialog';
import { FormField } from '@vibeterm/ui/field';
import { Notice } from '@vibeterm/ui/notice';
import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { Switch } from '@vibeterm/ui/switch';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type PasswordDraft, emptyPasswordDraft, parsePasswordDraft } from './relay-forms';

export interface PasswordDialogProps {
  open: boolean;
  busy: boolean;
  /** 提交失败的原因；成功由调用方关框。 */
  error: string | null;
  onOpenChange: (open: boolean) => void;
  /** 收的是已解析好的请求体，不是草稿：明文口令不再多传一手。 */
  onSubmit: (body: RelayPasswordRequest) => void;
}

/** 对话框正文。单独导出：Dialog 走 portal，静态渲染只看得到这一块。 */
export function PasswordDialogBody({
  draft,
  invalid,
  error,
  busy,
  onChange,
}: {
  draft: PasswordDraft;
  invalid: string | null;
  error: string | null;
  busy: boolean;
  onChange: (patch: Partial<PasswordDraft>) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-4" data-testid="relay-password-body">
      <label
        className="flex items-center justify-between gap-3 text-sm"
        htmlFor="relay-password-clear"
      >
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">{t('relay.admin.password.clear')}</span>
          <span className="text-xs text-muted-foreground">
            {t('relay.admin.password.clearHint')}
          </span>
        </span>
        <Switch
          id="relay-password-clear"
          checked={draft.clear}
          disabled={busy}
          aria-label={t('relay.admin.password.clear')}
          onCheckedChange={(next) => onChange({ clear: next === true })}
          data-testid="relay-password-clear"
        />
      </label>

      {!draft.clear && (
        <FormField
          id="relay-password-new"
          label={t('relay.admin.password.newPassword')}
          hint={t('relay.admin.password.newPasswordHint')}
          error={invalid ? t(invalid) : undefined}
        >
          <PasswordFieldWithGenerate
            id="relay-password-new"
            value={draft.password}
            disabled={busy}
            defaultGenerate
            onChange={(next) => onChange({ password: next })}
          />
        </FormField>
      )}

      <PasswordModeGroup value={draft.mode} busy={busy} onChange={(mode) => onChange({ mode })} />

      {error && (
        <Notice tone="error" testId="relay-password-error">
          {error}
        </Notice>
      )}
    </div>
  );
}

function PasswordModeGroup({
  value,
  busy,
  onChange,
}: {
  value: PasswordDraft['mode'];
  busy: boolean;
  onChange: (mode: PasswordDraft['mode']) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2" data-testid="relay-password-mode">
      <span id="relay-password-mode-label" className="text-sm font-medium">
        {t('relay.admin.password.modeLabel')}
      </span>
      <RadioGroup<PasswordDraft['mode']>
        value={value}
        onValueChange={onChange}
        disabled={busy}
        aria-labelledby="relay-password-mode-label"
      >
        <RadioCard
          value="keep"
          title={t('relay.admin.password.modeKeep')}
          description={t('relay.admin.password.modeKeepHint')}
          data-testid="relay-password-mode-keep"
        />
        <RadioCard
          value="kick"
          title={t('relay.admin.password.modeKick')}
          description={t('relay.admin.password.modeKickHint')}
          data-testid="relay-password-mode-kick"
        />
      </RadioGroup>
    </div>
  );
}

export function PasswordDialog({ open, busy, error, onOpenChange, onSubmit }: PasswordDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<PasswordDraft>(emptyPasswordDraft);
  const [invalid, setInvalid] = useState<string | null>(null);

  // 开与关都当场重置：关掉的对话框只是隐藏，草稿留着等于让一串明文口令长期挂在内存里。
  // 用「prop 变化时调整 state」而不是 effect：effect 要等一帧，那一帧里明文还在。
  const [lastOpen, setLastOpen] = useState(open);
  if (lastOpen !== open) {
    setLastOpen(open);
    setDraft(emptyPasswordDraft());
    setInvalid(null);
  }

  const submit = () => {
    const parsed = parsePasswordDraft(draft);
    if (parsed.body === null) {
      setInvalid(parsed.error);
      return;
    }
    setInvalid(null);
    onSubmit(parsed.body);
    // 交出去就立刻丢掉本地那份明文，不等对话框关闭。
    setDraft(emptyPasswordDraft());
  };

  return (
    <Dialog open={open} busy={busy} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="relay-password-dialog">
        <DialogHeader>
          <DialogTitle>{t('relay.admin.password.dialogTitle')}</DialogTitle>
          <DialogDescription>{t('relay.admin.password.dialogDescription')}</DialogDescription>
        </DialogHeader>

        <PasswordDialogBody
          draft={draft}
          invalid={invalid}
          error={error}
          busy={busy}
          onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
        />

        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button disabled={busy} onClick={submit} data-testid="relay-password-submit">
            {busy && <Loader2 className="animate-spin motion-reduce:animate-none" />}
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
