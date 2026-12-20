import type { TerminalShortcutAction } from '@vibeterm/shared';
import { isTouchFirstEnvironment } from '@vibeterm/terminal-ui';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { Input } from '@vibeterm/ui/input';
import { Keyboard, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ACTION_META } from './shortcut-action-meta';
import type { ShortcutAddFormModel } from './use-terminal-shortcuts-editor';

export interface ShortcutAddPanelProps {
  form: ShortcutAddFormModel;
  onAddAction: (action: TerminalShortcutAction) => void;
  onOpenKeyboard: () => void;
}

export function createHardwareCaptureHandlers(
  form: Pick<ShortcutAddFormModel, 'capturing' | 'setCapturing' | 'onCaptureKeyDown'>
) {
  return {
    onKeyDown: form.capturing ? form.onCaptureKeyDown : undefined,
    // Safari/WKWebView 桌面端点击 button 不赋予焦点，捕获态永远进不去——显式聚焦。
    onClick: (e: { currentTarget: { focus: () => void } }) => {
      if (form.capturing) {
        form.setCapturing(false);
        return;
      }
      e.currentTarget.focus();
      form.setCapturing(true);
    },
    onBlur: () => form.setCapturing(false),
  };
}

function HardwareCaptureButton({
  form,
  className,
  testId = 'shortcut-capture-input',
}: {
  form: ShortcutAddFormModel;
  className?: string;
  testId?: string;
}) {
  const { t } = useTranslation();

  return (
    <button
      type="button"
      aria-pressed={form.capturing}
      {...createHardwareCaptureHandlers(form)}
      className={cn(
        'rounded-lg border px-3 py-2.5 text-center text-sm outline-none transition-colors focus-visible:border-primary',
        form.capturing
          ? 'border-primary bg-primary/5 text-foreground'
          : 'border-border text-muted-foreground',
        className
      )}
      data-testid={testId}
    >
      {form.capturing
        ? t('settings.terminal.shortcuts.capturePrompt')
        : t('settings.terminal.shortcuts.captureHint')}
    </button>
  );
}

function CaptureButton({
  form,
  touchFirst,
  onOpenKeyboard,
}: {
  form: ShortcutAddFormModel;
  touchFirst: boolean;
  onOpenKeyboard: () => void;
}) {
  const { t } = useTranslation();

  if (touchFirst) {
    return (
      <button
        type="button"
        onClick={onOpenKeyboard}
        className="flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-border px-3 py-2.5 text-center text-sm text-foreground outline-none transition-colors hover:bg-muted/50 focus-visible:border-primary"
        data-testid="shortcut-capture-input"
      >
        <Keyboard className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>{t('settings.terminal.shortcuts.keyboard.open')}</span>
      </button>
    );
  }

  return (
    <div className="flex items-stretch gap-2">
      <HardwareCaptureButton form={form} className="min-w-0 flex-1" />
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="h-auto min-h-10 w-10 shrink-0"
        onClick={onOpenKeyboard}
        aria-label={t('settings.terminal.shortcuts.keyboard.open')}
        title={t('settings.terminal.shortcuts.keyboard.open')}
        data-testid="shortcut-keyboard-open"
      >
        <Keyboard className="h-4 w-4" />
      </Button>
    </div>
  );
}

function ActionButtons({ onAddAction }: { onAddAction: (action: TerminalShortcutAction) => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-1.5">
      {ACTION_META.map(({ action, icon: Icon }) => (
        <Button
          key={action}
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onAddAction(action)}
          data-testid={`shortcut-add-action-${action}`}
        >
          <Icon className="h-3.5 w-3.5" />
          {t(`settings.terminal.shortcuts.action.${action}`)}
        </Button>
      ))}
    </div>
  );
}

function ManualFields({ form }: { form: ShortcutAddFormModel }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Input
        value={form.manualLabel}
        onChange={(e) => form.setManualLabel(e.target.value)}
        placeholder={t('settings.terminal.shortcuts.labelPlaceholder')}
        className="h-9 w-24 font-mono"
        data-testid="shortcut-manual-label"
      />
      <Input
        value={form.manualPayload}
        onChange={(e) => form.setManualPayload(e.target.value)}
        placeholder={t('settings.terminal.shortcuts.payloadPlaceholder')}
        spellCheck={false}
        className="h-9 min-w-0 flex-1 font-mono text-xs"
        data-testid="shortcut-manual-payload"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={form.addManual}
        data-testid="shortcut-manual-add"
      >
        <Plus className="h-3.5 w-3.5" />
        {t('settings.terminal.shortcuts.add')}
      </Button>
    </div>
  );
}

/** 三种录入入口：按键捕获、内置动作、高级手填转义串。 */
export function ShortcutAddPanel({ form, onAddAction, onOpenKeyboard }: ShortcutAddPanelProps) {
  const { t } = useTranslation();
  const touchFirst = isTouchFirstEnvironment();

  return (
    <div className="space-y-3 rounded-lg border border-dashed border-border p-4">
      <span className="block font-medium text-sm">
        {t('settings.terminal.shortcuts.addShortcut')}
      </span>

      <CaptureButton form={form} touchFirst={touchFirst} onOpenKeyboard={onOpenKeyboard} />
      <ActionButtons onAddAction={onAddAction} />

      <button
        type="button"
        className="text-muted-foreground text-xs underline underline-offset-2"
        onClick={form.toggleAdvanced}
      >
        {t('settings.terminal.shortcuts.advanced')}
      </button>
      {form.advancedOpen && (
        <div className="space-y-2">
          {touchFirst && (
            <HardwareCaptureButton
              form={form}
              className="w-full"
              testId="shortcut-hardware-capture-input"
            />
          )}
          <ManualFields form={form} />
        </div>
      )}
    </div>
  );
}
