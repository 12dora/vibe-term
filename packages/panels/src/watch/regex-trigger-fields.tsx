import { WATCH_NO_MATCH_BEHAVIORS, isWatchNoMatchBehavior } from '@vibeterm/shared';
import type { AssistRegexResponse, WatchNoMatchBehavior } from '@vibeterm/shared';
import { Button } from '@vibeterm/ui/button';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@vibeterm/ui/select';
import { Loader2, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SetWatchRuleField } from './use-watch-rule-draft';
import {
  type WatchRuleDraft,
  isRegexTrigger,
  normalizeExtractGroup,
  normalizeUnchangedMinutes,
} from './watch-rule-draft';

const NO_MATCH_LABEL_KEYS = {
  reset: 'watch.form.noMatchReset',
  ignore: 'watch.form.noMatchIgnore',
} as const satisfies Record<WatchNoMatchBehavior, string>;

interface RegexTriggerFieldsProps {
  formId: string;
  draft: WatchRuleDraft;
  setField: SetWatchRuleField;
  assistDescription: string;
  onAssistDescriptionChange: (value: string) => void;
  onGenerateAssist: () => void;
  assistPending: boolean;
  assistResult: AssistRegexResponse | null;
}

export function RegexTriggerFields({
  formId,
  draft,
  setField,
  assistDescription,
  onAssistDescriptionChange,
  onGenerateAssist,
  assistPending,
  assistResult,
}: RegexTriggerFieldsProps) {
  const { t } = useTranslation();

  if (!isRegexTrigger(draft.triggerType)) {
    return null;
  }

  return (
    <>
      <div className="space-y-2 rounded-lg border border-dashed border-border p-3">
        <FormField label={t('watch.form.assistLabel')}>
          <div className="flex gap-2">
            <Input
              id={`${formId}-assist`}
              data-testid="watch-form-assist-input"
              value={assistDescription}
              onChange={(event) => onAssistDescriptionChange(event.target.value)}
              placeholder={t('watch.form.assistPlaceholder')}
            />
            <Button
              type="button"
              variant="secondary"
              data-testid="watch-form-assist-generate"
              disabled={!assistDescription.trim() || assistPending}
              onClick={onGenerateAssist}
            >
              {assistPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              {t('watch.form.assistButton')}
            </Button>
          </div>
        </FormField>
        {assistResult && (
          <div className="space-y-1 text-xs" data-testid="watch-form-assist-result">
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">
                {t('watch.form.assistExplanation')}:
              </span>{' '}
              {assistResult.explanation}
            </p>
            <p className="font-medium text-foreground">{t('watch.form.assistPreview')}:</p>
            {assistResult.preview.length === 0 ? (
              <p className="text-muted-foreground">{t('watch.form.assistPreviewEmpty')}</p>
            ) : (
              <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                {assistResult.preview.map((hit, index) => (
                  <li
                    // biome-ignore lint/suspicious/noArrayIndexKey: 预览命中是只读静态列表
                    key={index}
                    className="truncate rounded bg-muted px-1.5 py-0.5 font-mono"
                    title={hit}
                  >
                    {hit}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="grid grid-cols-[1fr_5rem] gap-2">
        <FormField label={t('watch.form.pattern')}>
          <Input
            id={`${formId}-pattern`}
            data-testid="watch-form-pattern"
            value={draft.pattern}
            onChange={(event) => setField('pattern', event.target.value)}
            placeholder={t('watch.form.patternPlaceholder')}
            className="font-mono"
          />
        </FormField>
        <FormField label={t('watch.form.flags')}>
          <Input
            id={`${formId}-flags`}
            data-testid="watch-form-flags"
            value={draft.patternFlags}
            onChange={(event) => setField('patternFlags', event.target.value)}
            placeholder={t('watch.form.flagsPlaceholder')}
            className="font-mono"
          />
        </FormField>
      </div>

      {draft.triggerType === 'unchanged' && (
        <div className="grid grid-cols-2 gap-2">
          <FormField label={t('watch.form.extractGroup')} hint={t('watch.form.extractGroupHint')}>
            <Input
              id={`${formId}-extract-group`}
              data-testid="watch-form-extract-group"
              type="number"
              min={0}
              step={1}
              value={draft.extractGroup}
              onChange={(event) =>
                setField('extractGroup', normalizeExtractGroup(event.target.value))
              }
            />
          </FormField>
          <FormField label={t('watch.form.unchangedMinutes')}>
            <Input
              id={`${formId}-unchanged-minutes`}
              data-testid="watch-form-unchanged-minutes"
              type="number"
              min={1}
              step={1}
              value={draft.unchangedMinutes}
              onChange={(event) =>
                setField('unchangedMinutes', normalizeUnchangedMinutes(event.target.value))
              }
            />
          </FormField>
          <FormField label={t('watch.form.noMatchBehavior')} className="col-span-2">
            <Select
              value={draft.noMatchBehavior}
              onValueChange={(value) => {
                if (isWatchNoMatchBehavior(value)) {
                  setField('noMatchBehavior', value);
                }
              }}
            >
              <SelectTrigger className="w-full" data-testid="watch-form-no-match-behavior">
                <SelectValue>{t(NO_MATCH_LABEL_KEYS[draft.noMatchBehavior])}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {WATCH_NO_MATCH_BEHAVIORS.map((behavior) => (
                  <SelectItem key={behavior} value={behavior}>
                    {t(NO_MATCH_LABEL_KEYS[behavior])}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
        </div>
      )}
    </>
  );
}
