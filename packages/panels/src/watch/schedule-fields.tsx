import { WATCH_FIRE_MODES, isWatchFireMode } from '@vibeterm/shared';
import type { WatchFireMode } from '@vibeterm/shared';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@vibeterm/ui/select';
import { useTranslation } from 'react-i18next';
import type { SetWatchRuleField } from './use-watch-rule-draft';
import {
  type WatchRuleDraft,
  normalizeCooldownSeconds,
  normalizeIntervalSeconds,
} from './watch-rule-draft';

const FIRE_MODE_LABEL_KEYS = {
  once: 'watch.form.fireOnce',
  repeat: 'watch.form.fireRepeat',
} as const satisfies Record<WatchFireMode, string>;

interface ScheduleFieldsProps {
  formId: string;
  draft: WatchRuleDraft;
  setField: SetWatchRuleField;
  minInterval: number;
}

export function ScheduleFields({ formId, draft, setField, minInterval }: ScheduleFieldsProps) {
  const { t } = useTranslation();

  return (
    <div className="grid grid-cols-2 gap-2">
      <FormField
        label={t('watch.form.intervalSeconds')}
        hint={t('watch.form.intervalHint', { min: minInterval })}
      >
        <Input
          id={`${formId}-interval`}
          data-testid="watch-form-interval"
          type="number"
          min={minInterval}
          step={1}
          value={draft.intervalSeconds}
          onChange={(event) =>
            setField('intervalSeconds', normalizeIntervalSeconds(event.target.value))
          }
        />
      </FormField>
      <div className="space-y-2">
        <FormField label={t('watch.form.fireMode')}>
          <Select
            value={draft.fireMode}
            onValueChange={(value) => {
              if (isWatchFireMode(value)) {
                setField('fireMode', value);
              }
            }}
          >
            <SelectTrigger className="w-full" data-testid="watch-form-fire-mode">
              <SelectValue>{t(FIRE_MODE_LABEL_KEYS[draft.fireMode])}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {WATCH_FIRE_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {t(FIRE_MODE_LABEL_KEYS[mode])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormField>
        {draft.fireMode === 'repeat' && (
          <Input
            data-testid="watch-form-cooldown"
            type="number"
            min={0}
            step={1}
            value={draft.cooldownSeconds}
            onChange={(event) =>
              setField('cooldownSeconds', normalizeCooldownSeconds(event.target.value))
            }
            aria-label={t('watch.form.cooldownSeconds')}
            placeholder={t('watch.form.cooldownSeconds')}
          />
        )}
      </div>
    </div>
  );
}
