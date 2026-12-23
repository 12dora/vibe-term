import { useMutation, useQuery } from '@tanstack/react-query';
import {
  assistRegex,
  createWatchRule,
  fetchLlmProviders,
  updateWatchRule,
} from '@vibeterm/api-client';
import { errorMessage } from '@vibeterm/shared';
import type { AssistRegexResponse, WatchRuleDto, WatchTriggerType } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { Button } from '@vibeterm/ui/button';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { toast } from '@vibeterm/ui/toast';
import { Loader2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LlmAugmentFields, LlmFields, ModelFields } from './llm-fields';
import { RegexTriggerFields } from './regex-trigger-fields';
import { ScheduleFields } from './schedule-fields';
import { useWatchRuleDraft } from './use-watch-rule-draft';
import {
  TRIGGER_TYPES,
  buildAssistRegexRequest,
  buildCreateWatchRuleRequest,
  buildUpdateWatchRuleRequest,
} from './watch-rule-draft';

interface WatchRuleFormProps {
  deviceId: string;
  paneId: string;
  rule: WatchRuleDto | null;
  onSaved: (created: boolean) => void;
  onCancel: () => void;
  /** 保存请求进行中：宿主弹窗此时不可关闭。 */
  onBusyChange?: (busy: boolean) => void;
}

function TriggerTypeField({
  formId,
  value,
  onValueChange,
}: {
  formId: string;
  value: WatchTriggerType;
  onValueChange: (next: WatchTriggerType) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <span id={`${formId}-type`} className="block text-sm font-medium">
        {t('watch.form.triggerType')}
      </span>
      <RadioGroup aria-labelledby={`${formId}-type`} value={value} onValueChange={onValueChange}>
        {TRIGGER_TYPES.map((type) => (
          <RadioCard
            key={type}
            value={type}
            data-testid={`watch-form-type-${type}`}
            title={t(`watch.type.${type}`)}
            description={t(`watch.typeDesc.${type}`)}
          />
        ))}
      </RadioGroup>
    </div>
  );
}

function FormActions({
  editing,
  saving,
  onCancel,
}: {
  editing: boolean;
  saving: boolean;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex justify-end gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={saving}
        onClick={onCancel}
        data-testid="watch-form-cancel"
      >
        {t('common.cancel')}
      </Button>
      <Button type="submit" disabled={saving} data-testid="watch-form-save">
        {saving && <Loader2 className="h-4 w-4 animate-spin" />}
        {t(editing ? 'watch.form.save' : 'watch.form.create')}
      </Button>
    </div>
  );
}

export function WatchRuleForm({
  deviceId,
  paneId,
  rule,
  onSaved,
  onCancel,
  onBusyChange,
}: WatchRuleFormProps) {
  const { t } = useTranslation();
  const { apiClient } = useRuntime();
  const formId = useId();

  const {
    draft,
    setField,
    selectTriggerType,
    selectProvider,
    selectModel,
    acceptAssistResult,
    minInterval,
    validate,
  } = useWatchRuleDraft(rule);

  const [assistDescription, setAssistDescription] = useState('');
  const [assistResult, setAssistResult] = useState<AssistRegexResponse | null>(null);

  const providersQuery = useQuery({
    queryKey: ['llm-providers'],
    queryFn: () => fetchLlmProviders(undefined, apiClient),
    throwOnError: false,
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (rule) {
        await updateWatchRule(rule.id, buildUpdateWatchRuleRequest(draft), apiClient);
        return false;
      }
      await createWatchRule(buildCreateWatchRuleRequest(draft, deviceId, paneId), apiClient);
      return true;
    },
    onSuccess: (created) => {
      toast.success(created ? t('watch.toast.created') : t('watch.toast.updated'));
      onSaved(created);
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });

  const saving = saveMutation.isPending;
  useEffect(() => {
    onBusyChange?.(saving);
    return () => onBusyChange?.(false);
  }, [saving, onBusyChange]);

  const assistMutation = useMutation({
    mutationFn: async () =>
      assistRegex(buildAssistRegexRequest(draft, assistDescription, deviceId, paneId), apiClient),
    onSuccess: (result) => {
      acceptAssistResult(result);
      setAssistResult(result);
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });

  const handleSubmit = (): void => {
    const error = validate();
    if (error) {
      toast.error(t(error.key, error.params));
      return;
    }
    saveMutation.mutate();
  };

  return (
    <form
      data-testid="watch-rule-form"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
    >
      <FormField label={t('watch.form.name')}>
        <Input
          id={`${formId}-name`}
          data-testid="watch-form-name"
          value={draft.name}
          maxLength={120}
          onChange={(event) => setField('name', event.target.value)}
          placeholder={t('watch.form.namePlaceholder')}
        />
      </FormField>

      <TriggerTypeField
        formId={formId}
        value={draft.triggerType}
        onValueChange={selectTriggerType}
      />

      <RegexTriggerFields
        formId={formId}
        draft={draft}
        setField={setField}
        assistDescription={assistDescription}
        onAssistDescriptionChange={setAssistDescription}
        onGenerateAssist={() => assistMutation.mutate()}
        assistPending={assistMutation.isPending}
        assistResult={assistResult}
      />

      <LlmFields formId={formId} draft={draft} setField={setField} />

      <ModelFields
        formId={formId}
        draft={draft}
        onSelectProvider={selectProvider}
        onSelectModel={selectModel}
        providers={providersQuery.data?.providers ?? []}
      />

      <LlmAugmentFields draft={draft} setField={setField} />

      <ScheduleFields formId={formId} draft={draft} setField={setField} minInterval={minInterval} />

      <FormActions editing={rule !== null} saving={saveMutation.isPending} onCancel={onCancel} />
    </form>
  );
}
