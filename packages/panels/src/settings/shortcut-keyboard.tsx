import type { CapturedShortcut } from '@vibeterm/terminal-ui';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@vibeterm/ui/sheet';
import { CornerDownLeft, Delete, RotateCcw } from 'lucide-react';
import { Fragment, useMemo, useReducer } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ARROW_ROW,
  BOTTOM_ACTION_ROW,
  INITIAL_KEYBOARD_STATE,
  type KeyboardPage,
  MODIFIER_OPTIONS,
  type ModifierKey,
  type ModifierState,
  PAGE_OPTIONS,
  PAGE_ROWS,
  type ShortcutKeyboardAction,
  type ShortcutKeyboardState,
  type VirtualKeySpec,
  encodeShortcutChord,
  hasActiveSelection,
  keyDisplayLabel,
  previewKeycaps,
  shortcutKeyboardReducer,
} from './shortcut-keyboard-model';

export interface ShortcutKeyboardProps {
  open: boolean;
  editing: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (shortcut: CapturedShortcut) => void;
}

export interface ShortcutKeyboardBodyProps {
  state: ShortcutKeyboardState;
  editing: boolean;
  dispatch: (action: ShortcutKeyboardAction) => void;
  onConfirm: (shortcut: CapturedShortcut) => void;
}

const KEY_BASE =
  'inline-flex min-h-10 min-w-0 select-none touch-manipulation items-center justify-center rounded-lg border px-0.5 font-mono text-[13px] font-medium transition-[transform,background-color,border-color,color,opacity] duration-(--vibeterm-motion-fast) ease-out active:scale-[0.95] active:translate-y-px active:shadow-none motion-reduce:active:scale-100 motion-reduce:active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60';
const KEY_ACTIVE =
  'border-primary bg-primary text-primary-foreground font-semibold shadow-xs hover:bg-primary/90';
const KEY_SURFACE =
  'border-border/80 bg-card text-foreground shadow-[0_1px_0_0_var(--border)] hover:bg-accent/50 dark:bg-accent/70';
const KEY_ACTION =
  'border-border/80 bg-muted text-foreground shadow-[0_1px_0_0_var(--border)] hover:bg-accent/70 dark:bg-muted/90';

function ComboPreview({
  state,
  encoded,
  onClear,
  className,
}: {
  state: ShortcutKeyboardState;
  encoded: CapturedShortcut | null;
  onClear: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const caps = previewKeycaps(state);
  const active = hasActiveSelection(state);
  const unsupported = state.selectedKey !== null && encoded === null;

  return (
    <div className={cn('space-y-1', className)}>
      <div className="relative flex min-h-10 items-center justify-center rounded-xl border border-border/70 bg-muted/40 px-10 py-1">
        {caps.length > 0 ? (
          <div className="flex flex-wrap items-center justify-center gap-1">
            {caps.map((cap, index) => (
              <Fragment key={cap}>
                {index > 0 && (
                  <span className="text-muted-foreground text-[11px]" aria-hidden="true">
                    +
                  </span>
                )}
                <kbd
                  className={cn(
                    'inline-flex min-w-7 items-center justify-center rounded-md border px-2 py-0.5 font-mono text-xs font-semibold shadow-[0_1px_0_0_var(--border)]',
                    unsupported
                      ? 'border-destructive/40 bg-destructive/10 text-destructive shadow-none'
                      : 'border-border bg-card text-foreground'
                  )}
                >
                  {cap}
                </kbd>
              </Fragment>
            ))}
          </div>
        ) : (
          <span className="text-muted-foreground text-xs">
            {t('settings.terminal.shortcuts.keyboard.placeholder')}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onClear}
          disabled={!active}
          aria-label={t('settings.terminal.shortcuts.keyboard.reset')}
          title={t('settings.terminal.shortcuts.keyboard.reset')}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          data-testid="shortcut-keyboard-reset"
        >
          <RotateCcw className="size-3.5" />
        </Button>
      </div>
      {unsupported && (
        <output className="block text-center text-destructive text-xs">
          {t('settings.terminal.shortcuts.keyboard.unsupported')}
        </output>
      )}
    </div>
  );
}

function ModifierBar({
  mods,
  onToggle,
  className,
}: {
  mods: ModifierState;
  onToggle: (modifier: ModifierKey) => void;
  className?: string;
}) {
  return (
    <div className={cn('grid grid-cols-3 gap-1.5', className)}>
      {MODIFIER_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          type="button"
          aria-pressed={mods[opt.id]}
          onClick={() => onToggle(opt.id)}
          data-testid={`shortcut-keyboard-${opt.id}`}
          className={cn(
            KEY_BASE,
            'font-sans text-xs tracking-wide',
            mods[opt.id] ? KEY_ACTIVE : KEY_ACTION
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function PageSwitcher({
  page,
  onSelect,
  className,
}: {
  page: KeyboardPage;
  onSelect: (page: KeyboardPage) => void;
  className?: string;
}) {
  return (
    <div className={cn('grid grid-cols-3 gap-1 rounded-xl bg-muted p-1', className)}>
      {PAGE_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          type="button"
          aria-pressed={page === opt.id}
          onClick={() => onSelect(opt.id)}
          data-testid={`shortcut-keyboard-${opt.id}`}
          className={cn(
            'h-8 select-none touch-manipulation whitespace-nowrap rounded-lg px-2 text-xs font-medium transition-colors duration-(--vibeterm-motion-fast) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 short-landscape:px-1',
            page === opt.id
              ? 'bg-background text-foreground shadow-xs dark:bg-card'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function KeyButton({
  spec,
  selected,
  mods,
  hasMods,
  onSelect,
}: {
  spec: VirtualKeySpec;
  selected: boolean;
  mods: ModifierState;
  hasMods: boolean;
  onSelect: (rawKey: string) => void;
}) {
  const display = keyDisplayLabel(spec, mods.shift);
  const representable = !hasMods || encodeShortcutChord(spec.rawKey, mods) !== null;
  const isAction = spec.tone === 'action';
  const isArrow = spec.tone === 'arrow';

  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={spec.ariaLabel ?? display}
      onClick={() => onSelect(spec.rawKey)}
      style={{ flex: `${spec.flex ?? 1} 1 0%` }}
      data-testid={`shortcut-key-${spec.rawKey}`}
      className={cn(
        KEY_BASE,
        isAction && 'font-sans text-[11px] sm:text-xs',
        isArrow && 'text-lg leading-none',
        selected ? KEY_ACTIVE : isAction ? KEY_ACTION : KEY_SURFACE,
        !selected && !representable && 'opacity-45'
      )}
    >
      {spec.icon === 'backspace' ? (
        <Delete className="size-4" />
      ) : spec.icon === 'enter' ? (
        <span className="inline-flex items-center gap-1 truncate">
          <CornerDownLeft className="size-3.5 shrink-0" />
          <span>{display}</span>
        </span>
      ) : (
        <span className="truncate">{display}</span>
      )}
    </button>
  );
}

export function ShortcutKeyboardBody({
  state,
  editing,
  dispatch,
  onConfirm,
}: ShortcutKeyboardBodyProps) {
  const { t } = useTranslation();
  const hasMods = state.mods.ctrl || state.mods.alt || state.mods.shift;
  const encoded = useMemo(
    () => (state.selectedKey !== null ? encodeShortcutChord(state.selectedKey, state.mods) : null),
    [state.selectedKey, state.mods]
  );
  const rows = [...PAGE_ROWS[state.page], ARROW_ROW, BOTTOM_ACTION_ROW];

  return (
    <div className="flex flex-col gap-2 px-2 pb-1 sm:gap-2.5 sm:px-3.5 short-landscape:grid short-landscape:grid-cols-[minmax(195px,220px)_minmax(0,1fr)] short-landscape:grid-rows-[auto_auto_auto_1fr]">
      <ComboPreview
        state={state}
        encoded={encoded}
        onClear={() => dispatch({ type: 'clear' })}
        className="short-landscape:col-start-1 short-landscape:row-start-1"
      />
      <ModifierBar
        mods={state.mods}
        onToggle={(modifier) => dispatch({ type: 'toggleModifier', modifier })}
        className="short-landscape:col-start-1 short-landscape:row-start-2"
      />
      <PageSwitcher
        page={state.page}
        onSelect={(page) => dispatch({ type: 'setPage', page })}
        className="short-landscape:col-start-1 short-landscape:row-start-3"
      />

      <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-muted/50 p-1.5 sm:gap-1.5 dark:bg-muted/30 short-landscape:col-start-2 short-landscape:row-start-1 short-landscape:row-span-4">
        {rows.map((row) => (
          <div
            key={row.id}
            className={cn(
              'flex w-full items-stretch gap-[3px] sm:gap-1',
              row.stagger === 'home' && 'px-[4.5%]'
            )}
          >
            {row.stagger === 'bottom' && (
              <span
                aria-hidden="true"
                className="pointer-events-none"
                style={{ flex: '0.9 1 0%' }}
              />
            )}
            {row.keys.map((spec) => (
              <KeyButton
                key={spec.rawKey}
                spec={spec}
                selected={state.selectedKey === spec.rawKey}
                mods={state.mods}
                hasMods={hasMods}
                onSelect={(key) => dispatch({ type: 'selectKey', key })}
              />
            ))}
          </div>
        ))}
      </div>

      <Button
        type="button"
        variant="default"
        className="h-10 w-full rounded-xl text-sm font-medium sm:h-11 short-landscape:col-start-1 short-landscape:row-start-4 short-landscape:self-end"
        disabled={encoded === null}
        onClick={() => {
          if (encoded) onConfirm(encoded);
        }}
        data-testid="shortcut-keyboard-confirm"
      >
        {editing
          ? t('settings.terminal.shortcuts.keyboard.apply')
          : t('settings.terminal.shortcuts.add')}
      </Button>
    </div>
  );
}

export function ShortcutKeyboard({
  open,
  editing,
  onOpenChange,
  onConfirm,
}: ShortcutKeyboardProps) {
  const { t } = useTranslation();
  const [state, dispatch] = useReducer(shortcutKeyboardReducer, INITIAL_KEYBOARD_STATE);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) dispatch({ type: 'reset' });
    onOpenChange(nextOpen);
  };

  const handleConfirm = (shortcut: CapturedShortcut) => {
    onConfirm(shortcut);
    handleOpenChange(false);
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent
        side="bottom"
        className="mx-auto w-full max-w-lg max-h-[96dvh] gap-1.5 overflow-y-auto rounded-t-2xl border-t pb-[max(0.75rem,var(--vibeterm-safe-area-bottom))] sm:gap-2 sm:border sm:border-b-0 short-landscape:max-w-3xl short-landscape:pl-[env(safe-area-inset-left,0px)] short-landscape:pr-[env(safe-area-inset-right,0px)]"
        data-testid="shortcut-keyboard"
      >
        <SheetHeader className="flex-row items-center px-4 pt-2.5 pb-0 pr-11 sm:pt-3">
          <SheetTitle className="text-sm font-semibold">
            {t('settings.terminal.shortcuts.keyboard.title')}
          </SheetTitle>
        </SheetHeader>
        <ShortcutKeyboardBody
          state={state}
          editing={editing}
          dispatch={dispatch}
          onConfirm={handleConfirm}
        />
      </SheetContent>
    </Sheet>
  );
}
