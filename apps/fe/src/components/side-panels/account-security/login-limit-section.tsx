// 账号安全面板的「登录限制」：预设三档 + 自定义，保存即签一条 `login-policy` 记录（全网生效）。
// 有节点低于 2.10.0 时记录写不进去：整块只读，列出要先升级的节点。

import {
  LOGIN_POLICY_PRESETS,
  LOGIN_POLICY_PRESET_NAMES,
  type LoginPolicyPreset,
  type LoginPolicyStatus,
  MIN_LOGIN_POLICY_RECORD_VERSION,
} from '@vibeterm/shared/auth';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@vibeterm/ui/select';
import { Switch } from '@vibeterm/ui/switch';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DURATION_UNITS, type DurationDraft, type DurationUnit } from './duration-field';
import {
  type LoginLimitDraft,
  type LoginLimitErrors,
  presetSummary,
  withPreset,
} from './login-limit-form';
import { Feedback, Section } from './section';
import {
  type LoginLimitFeedback,
  type LoginLimitStateOptions,
  useLoginLimitState,
} from './use-login-limit-state';

export { loginLimitErrorText } from './use-login-limit-state';

const NS = 'auth.security.loginLimit';

export function LoginLimitSection(props: LoginLimitStateOptions) {
  const { t } = useTranslation();
  const state = useLoginLimitState(props);
  const { status, draft, loadError } = state;
  return (
    <Section title={t(`${NS}.title`)} description={t(`${NS}.description`)}>
      <div data-testid="security-login-limit" className="flex flex-col gap-3">
        {loadError ? (
          <Feedback tone="error" text={t(`${NS}.loadFailed`, { error: loadError })} />
        ) : null}
        {!status || !draft ? (
          loadError ? null : (
            <Loader2 className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" />
          )
        ) : (
          <LoginLimitForm
            status={status}
            draft={draft}
            errors={state.errors}
            busy={state.busy}
            dirty={state.dirty}
            feedback={state.feedback}
            onChange={state.change}
            onSave={() => void state.save()}
          />
        )}
      </div>
    </Section>
  );
}

export interface LoginLimitFormProps {
  status: LoginPolicyStatus;
  draft: LoginLimitDraft;
  errors: LoginLimitErrors;
  busy: boolean;
  dirty: boolean;
  feedback: LoginLimitFeedback | null;
  onChange: (next: LoginLimitDraft) => void;
  onSave: () => void;
}

/** 表单本体（无请求）：单测直接静态渲染它。 */
export function LoginLimitForm({
  status,
  draft,
  errors,
  busy,
  dirty,
  feedback,
  onChange,
  onSave,
}: LoginLimitFormProps) {
  const { t } = useTranslation();
  const locked = !status.writable;
  const disabled = busy || locked;
  return (
    <>
      {locked ? <LoginLimitBlockers status={status} /> : null}
      {status.source === 'default' ? (
        <p className="text-xs text-muted-foreground" data-testid="security-login-limit-default">
          {t(`${NS}.sourceDefault`)}
        </p>
      ) : null}
      <RadioGroup
        aria-label={t(`${NS}.title`)}
        className="sm:grid-cols-2"
        value={draft.preset}
        disabled={disabled}
        onValueChange={(preset) => onChange(withPreset(draft, preset))}
      >
        {LOGIN_POLICY_PRESET_NAMES.map((preset) => (
          <PresetCard key={preset} preset={preset} />
        ))}
      </RadioGroup>
      {draft.preset === 'custom' ? (
        <CustomFields draft={draft} errors={errors} disabled={disabled} onChange={onChange} />
      ) : null}
      {errors.form ? <Feedback tone="error" text={errors.form} /> : null}
      <label
        className="flex items-center justify-between gap-3"
        htmlFor="security-login-limit-exempt"
      >
        <span className="min-w-0">
          <span className="block text-sm">{t(`${NS}.exemptLocal`)}</span>
          <span className="block text-xs text-muted-foreground">{t(`${NS}.exemptLocalHint`)}</span>
        </span>
        <Switch
          id="security-login-limit-exempt"
          checked={draft.exemptLocal}
          disabled={disabled}
          onCheckedChange={(checked) => onChange({ ...draft, exemptLocal: checked === true })}
          data-testid="security-login-limit-exempt"
        />
      </label>
      {feedback ? <Feedback tone={feedback.tone} text={feedback.text} /> : null}
      <div className="flex sm:justify-end">
        <Button
          type="button"
          className="w-full sm:w-auto"
          disabled={disabled || !dirty}
          onClick={onSave}
          data-testid="security-login-limit-save"
        >
          {busy ? <Loader2 className="animate-spin" /> : null}
          {t(`${NS}.save`)}
        </Button>
      </div>
    </>
  );
}

export function LoginLimitBlockers({ status }: { status: LoginPolicyStatus }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1 text-xs" data-testid="security-login-limit-blocked">
      <Feedback
        tone="error"
        text={t(`${NS}.blocked`, { version: MIN_LOGIN_POLICY_RECORD_VERSION })}
      />
      <ul className="flex flex-col gap-0.5 text-muted-foreground">
        {status.blockers.map((node) => (
          <li
            key={node.nodeId}
            className="truncate"
            title={node.name}
            data-testid={`security-login-limit-blocker-${node.nodeId}`}
          >
            {node.name} · {node.version ? `v${node.version}` : t(`${NS}.versionUnknown`)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PresetCard({ preset }: { preset: LoginPolicyPreset }) {
  const { t } = useTranslation();
  const summary = preset === 'custom' ? null : presetSummary(t, LOGIN_POLICY_PRESETS[preset]);
  return (
    <RadioCard
      value={preset}
      title={t(`${NS}.preset.${preset}`)}
      description={
        summary ? (
          <>
            <span className="block">{summary.ip}</span>
            <span className="block">{summary.account}</span>
          </>
        ) : undefined
      }
      data-testid={`security-login-limit-preset-${preset}`}
    />
  );
}

function CustomFields({
  draft,
  errors,
  disabled,
  onChange,
}: {
  draft: LoginLimitDraft;
  errors: LoginLimitErrors;
  disabled: boolean;
  onChange: (next: LoginLimitDraft) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2" data-testid="security-login-limit-custom">
      <CountField
        id="ipFailThreshold"
        label={t(`${NS}.fields.ipFailThreshold`)}
        value={draft.ipFailThreshold}
        error={errors.ipFailThreshold}
        disabled={disabled}
        onChange={(value) => onChange({ ...draft, ipFailThreshold: value })}
      />
      <DurationField
        id="ipLockBase"
        label={t(`${NS}.fields.ipLockBase`)}
        value={draft.ipLockBase}
        error={errors.ipLockBase}
        disabled={disabled}
        onChange={(value) => onChange({ ...draft, ipLockBase: value })}
      />
      <DurationField
        id="ipLockMax"
        label={t(`${NS}.fields.ipLockMax`)}
        value={draft.ipLockMax}
        error={errors.ipLockMax}
        disabled={disabled}
        onChange={(value) => onChange({ ...draft, ipLockMax: value })}
      />
      <p className="text-xs text-muted-foreground">{t(`${NS}.ladderHint`)}</p>
      <CountField
        id="accountFailPerHour"
        label={t(`${NS}.fields.accountFailPerHour`)}
        value={draft.accountFailPerHour}
        error={errors.accountFailPerHour}
        disabled={disabled}
        onChange={(value) => onChange({ ...draft, accountFailPerHour: value })}
      />
      <DurationField
        id="accountLock"
        label={t(`${NS}.fields.accountLock`)}
        value={draft.accountLock}
        error={errors.accountLock}
        disabled={disabled}
        onChange={(value) => onChange({ ...draft, accountLock: value })}
      />
    </div>
  );
}

/**
 * 一行一项：标题 | 数字 | 单位，错误另起一行。FormField 只关联数字框，
 * 单位下拉不能放进去——同一个 Field 里的第二个控件会领到与数字框相同的 id。
 */
const FIELD_ROW_CLASS = 'grid grid-cols-[minmax(0,1fr)_5rem_5rem] items-center gap-x-1.5 gap-y-1';
const FIELD_CELLS_CLASS = 'contents *:data-[slot=field-error]:col-span-3';
const UNIT_CELL_CLASS = 'col-start-3 row-start-1';

function CountField({
  id,
  label,
  value,
  error,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  error?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const testId = `security-login-limit-${id}`;
  return (
    <div className={FIELD_ROW_CLASS}>
      <FormField id={testId} label={label} error={error} className={FIELD_CELLS_CLASS}>
        <Input
          inputMode="numeric"
          className="text-right"
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        />
      </FormField>
      <span className={cn(UNIT_CELL_CLASS, 'text-xs text-muted-foreground')}>
        {t(`${NS}.unit.times`)}
      </span>
    </div>
  );
}

function DurationField({
  id,
  label,
  value,
  error,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: DurationDraft;
  error?: string;
  disabled: boolean;
  onChange: (value: DurationDraft) => void;
}) {
  const { t } = useTranslation();
  const testId = `security-login-limit-${id}`;
  return (
    <div className={FIELD_ROW_CLASS}>
      <FormField id={testId} label={label} error={error} className={FIELD_CELLS_CLASS}>
        <Input
          inputMode="numeric"
          className="text-right"
          value={value.value}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, value: event.target.value })}
          data-testid={testId}
        />
      </FormField>
      <Select
        value={value.unit}
        onValueChange={(next) => next && onChange({ ...value, unit: next as DurationUnit })}
      >
        <SelectTrigger
          className={cn(UNIT_CELL_CLASS, 'w-full')}
          disabled={disabled}
          aria-label={label}
          data-testid={`${testId}-unit`}
        >
          <SelectValue>{t(`${NS}.unit.${value.unit}`)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {DURATION_UNITS.map((unit) => (
            <SelectItem key={unit} value={unit}>
              {t(`${NS}.unit.${unit}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
