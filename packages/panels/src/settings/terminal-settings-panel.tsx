import type { KeyboardBehaviorMode, PredictiveEchoMode, TerminalCopyMode } from '@vibeterm/stores';
import { useUIStore } from '@vibeterm/stores/react';
import { FONT_MANIFEST, getFontEntry } from '@vibeterm/theme';
import { cn } from '@vibeterm/ui';
import { Input } from '@vibeterm/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@vibeterm/ui/select';
import { Skeleton } from '@vibeterm/ui/skeleton';
import { Switch } from '@vibeterm/ui/switch';
import { Check } from 'lucide-react';
import {
  type KeyboardEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { TerminalShortcutsEditor } from './TerminalShortcutsEditor';
import { type NumericDraftController, createNumericDraft } from './numeric-setting-draft';

// 预览要拉起 Ghostty 的 WASM 与终端字体，是这个面板最重的一块，却和上手就要改的
// 字号/行高/字体/快捷键毫无依赖关系：切成独立 chunk，控件先出来，预览随后补上。
const TerminalPreview = lazy(() =>
  import('@vibeterm/terminal-ui').then((m) => ({ default: m.TerminalPreview }))
);

const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 28;
const LINE_HEIGHT_MIN = 1;
const LINE_HEIGHT_MAX = 2;

// 手机键盘弹出时的页面避让模式（issue #27），并入终端设置。
const KEYBOARD_MODE_ITEMS = [
  {
    value: 'lift',
    labelKey: 'terminal.keyboardBehavior.modeLift',
    descKey: 'terminal.keyboardBehavior.modeLiftDesc',
  },
  {
    value: 'resize',
    labelKey: 'terminal.keyboardBehavior.modeResize',
    descKey: 'terminal.keyboardBehavior.modeResizeDesc',
  },
  {
    value: 'follow',
    labelKey: 'terminal.keyboardBehavior.modeFollow',
    descKey: 'terminal.keyboardBehavior.modeFollowDesc',
  },
] as const satisfies ReadonlyArray<{
  value: KeyboardBehaviorMode;
  labelKey: string;
  descKey: string;
}>;

const COPY_MODE_ITEMS = [
  {
    value: 'auto',
    labelKey: 'settings.terminal.copyMode.auto',
  },
  {
    value: 'button',
    labelKey: 'settings.terminal.copyMode.button',
  },
] as const satisfies ReadonlyArray<{
  value: TerminalCopyMode;
  labelKey: string;
}>;

const PREDICTIVE_ECHO_ITEMS = [
  { value: 'auto', labelKey: 'settings.terminal.predictiveEcho.auto' },
  { value: 'on', labelKey: 'settings.terminal.predictiveEcho.on' },
  { value: 'off', labelKey: 'settings.terminal.predictiveEcho.off' },
] as const satisfies ReadonlyArray<{
  value: PredictiveEchoMode;
  labelKey: string;
}>;

function PreferenceOptionList<T extends string>({
  label,
  hint,
  items,
  value,
  onChange,
  testIdPrefix,
  layout = 'column',
}: {
  label: string;
  hint?: string;
  items: ReadonlyArray<{ value: T; labelKey: string; descKey?: string }>;
  value: T;
  onChange: (next: T) => void;
  testIdPrefix: string;
  layout?: 'row' | 'column';
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <span className="block text-sm font-medium">{label}</span>
      {hint ? <p className="text-muted-foreground text-xs">{hint}</p> : null}
      <div
        data-testid={`${testIdPrefix}-list`}
        data-layout={layout}
        className={layout === 'row' ? 'flex flex-row flex-wrap gap-2' : 'flex flex-col gap-2'}
      >
        {items.map((item) => {
          const selected = value === item.value;
          return (
            <button
              key={item.value}
              type="button"
              onClick={() => onChange(item.value)}
              aria-pressed={selected}
              data-testid={`${testIdPrefix}-${item.value}`}
              className={cn(
                'flex items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                // 11rem×2 + gap-2 ≈ 360px：更窄时折行，并排时两钮等宽。
                layout === 'row' && 'min-w-[11rem] flex-1 basis-[calc(50%-0.25rem)]',
                selected ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50'
              )}
            >
              <span
                className={cn(
                  'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
                  selected
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-muted-foreground/40'
                )}
              >
                {selected && <Check className="h-3.5 w-3.5" />}
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium">{t(item.labelKey)}</span>
                {item.descKey ? (
                  <span className="text-muted-foreground text-xs leading-snug">
                    {t(item.descKey)}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function TerminalPreviewSection() {
  const { t } = useTranslation();
  const fontSize = useUIStore((state) => state.terminalFontSize);
  const lineHeight = useUIStore((state) => state.terminalLineHeight);
  // 占位高度与 TerminalPreview 自己的算法一致（约 12 行），预览挂上来时版式不跳。
  const heightPx = Math.ceil(fontSize * lineHeight * 12);

  return (
    <div className="space-y-2">
      <span className="block text-sm font-medium">{t('settings.terminal.preview')}</span>
      <Suspense
        fallback={
          <Skeleton
            className="w-full border"
            style={{ height: `${heightPx}px` }}
            data-testid="terminal-preview-placeholder"
          />
        }
      >
        <TerminalPreview />
      </Suspense>
    </div>
  );
}

/**
 * 数字设置项：输入只改本地草稿，提交走失焦 / 回车 / 停手 250 ms 后的延时窗口
 * （见 `numeric-setting-draft.ts`）。store 值被别处改掉时才回灌草稿——自己刚提交的那次不回灌，
 * 否则延时提交会把用户还在敲的内容改写掉。
 */
function useNumericSetting(
  value: number,
  commit: (next: number) => void,
  min: number,
  max: number
) {
  const [draft, setDraft] = useState(() => String(value));
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const minRef = useRef(min);
  minRef.current = min;
  const maxRef = useRef(max);
  maxRef.current = max;

  const draftRef = useRef<NumericDraftController | null>(null);
  if (!draftRef.current) {
    draftRef.current = createNumericDraft(value, {
      commit: (next) => commitRef.current(next),
      onDraft: setDraft,
      min: () => minRef.current,
      max: () => maxRef.current,
    });
  }
  const controller = draftRef.current;

  useEffect(() => {
    controller.syncFromStore(value);
  }, [controller, value]);

  // 卸载走 flush 而不是 cancel：Escape 关 Sheet / 路由离开时 DOM 移除不会可靠触发 blur，
  // cancel 会把用户刚敲进去的合法字号/行高丢掉。
  useEffect(() => () => controller.teardown(), [controller]);

  const onBlur = useCallback(() => controller.commitNow(), [controller]);
  const onChange = useCallback((raw: string) => controller.change(raw), [controller]);
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') controller.commitNow();
    },
    [controller]
  );

  return { value: draft, onChange, onBlur, onKeyDown };
}

function TerminalPreferenceRows() {
  const { t } = useTranslation();
  const keyboardMode = useUIStore((state) => state.keyboardBehaviorMode);
  const setKeyboardMode = useUIStore((state) => state.setKeyboardBehaviorMode);
  const copyMode = useUIStore((state) => state.terminalCopyMode);
  const setCopyMode = useUIStore((state) => state.setTerminalCopyMode);
  const predictiveEcho = useUIStore((state) => state.predictiveEcho);
  const setPredictiveEcho = useUIStore((state) => state.setPredictiveEcho);
  const predictInTui = useUIStore((state) => state.predictiveEchoInTui);
  const setPredictInTui = useUIStore((state) => state.setPredictiveEchoInTui);

  return (
    <>
      <PreferenceOptionList
        label={t('settings.terminal.copyMode.label')}
        hint={t('settings.terminal.copyMode.hint')}
        items={COPY_MODE_ITEMS}
        value={copyMode}
        onChange={setCopyMode}
        testIdPrefix="copy-mode-option"
        layout="row"
      />

      <PreferenceOptionList
        label={t('settings.terminal.predictiveEcho.label')}
        hint={t('settings.terminal.predictiveEcho.hint')}
        items={PREDICTIVE_ECHO_ITEMS}
        value={predictiveEcho}
        onChange={setPredictiveEcho}
        testIdPrefix="predictive-echo-option"
      />

      <div className="flex items-center justify-between gap-3">
        <span className="text-sm">{t('settings.terminal.predictiveEcho.inTui')}</span>
        <Switch
          checked={predictInTui}
          disabled={predictiveEcho === 'off'}
          onCheckedChange={setPredictInTui}
          aria-label={t('settings.terminal.predictiveEcho.inTui')}
          data-testid="predictive-echo-in-tui"
        />
      </div>

      <PreferenceOptionList
        label={t('terminal.keyboardBehavior.title')}
        hint={t('terminal.keyboardBehavior.description')}
        items={KEYBOARD_MODE_ITEMS}
        value={keyboardMode}
        onChange={setKeyboardMode}
        testIdPrefix="keyboard-behavior-option"
      />
    </>
  );
}

/**
 * 终端设置面板（设置页 Tab 与终端页右上角 Sheet 复用同一组件）。
 * 字体/键盘行为即改即生效；字号/行高在失焦、回车或停手后生效（见 `useNumericSetting`）。
 * 全部仅保存在当前浏览器。
 */
export function TerminalSettingsPanel({
  showPreview = true,
  showShortcuts = true,
}: {
  showPreview?: boolean;
  /** 是否在面板内联快捷键编辑器（Sheet=true 单弹层；设置页 Tab=false 由独立卡片承载） */
  showShortcuts?: boolean;
}) {
  const { t } = useTranslation();

  const terminalFontSize = useUIStore((state) => state.terminalFontSize);
  const setTerminalFontSize = useUIStore((state) => state.setTerminalFontSize);
  const terminalLineHeight = useUIStore((state) => state.terminalLineHeight);
  const setTerminalLineHeight = useUIStore((state) => state.setTerminalLineHeight);
  const terminalFontId = useUIStore((state) => state.terminalFontId);
  const setTerminalFontId = useUIStore((state) => state.setTerminalFontId);

  const fontSizeField = useNumericSetting(
    terminalFontSize,
    setTerminalFontSize,
    FONT_SIZE_MIN,
    FONT_SIZE_MAX
  );
  const lineHeightField = useNumericSetting(
    terminalLineHeight,
    setTerminalLineHeight,
    LINE_HEIGHT_MIN,
    LINE_HEIGHT_MAX
  );

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground text-sm">{t('settings.terminal.description')}</p>

      {showPreview && <TerminalPreviewSection />}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="terminal-font-size">
            {t('settings.terminal.fontSize')}
          </label>
          <Input
            id="terminal-font-size"
            data-testid="terminal-font-size"
            type="number"
            min={FONT_SIZE_MIN}
            max={FONT_SIZE_MAX}
            step={1}
            value={fontSizeField.value}
            onChange={(event) => fontSizeField.onChange(event.target.value)}
            onBlur={fontSizeField.onBlur}
            onKeyDown={fontSizeField.onKeyDown}
            className="min-h-10"
          />
        </div>

        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="terminal-line-height">
            {t('settings.terminal.lineHeight')}
          </label>
          <Input
            id="terminal-line-height"
            data-testid="terminal-line-height"
            type="number"
            min={LINE_HEIGHT_MIN}
            max={LINE_HEIGHT_MAX}
            step={0.1}
            value={lineHeightField.value}
            onChange={(event) => lineHeightField.onChange(event.target.value)}
            onBlur={lineHeightField.onBlur}
            onKeyDown={lineHeightField.onKeyDown}
            className="min-h-10"
          />
        </div>
      </div>

      <div className="space-y-2">
        <label className="block text-sm font-medium" htmlFor="terminal-font-family">
          {t('settings.terminal.fontFamily')}
        </label>
        <Select
          value={terminalFontId}
          onValueChange={(value) => {
            if (value) {
              setTerminalFontId(value);
            }
          }}
        >
          <SelectTrigger
            id="terminal-font-family"
            data-testid="terminal-font-family"
            className="min-h-10 w-full"
          >
            <SelectValue>{getFontEntry(terminalFontId).displayName}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {FONT_MANIFEST.map((font) => (
              <SelectItem key={font.id} value={font.id}>
                {font.displayName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <TerminalPreferenceRows />

      <p className="text-muted-foreground text-xs">{t('settings.terminal.savedInBrowser')}</p>

      {showShortcuts && (
        <>
          <div className="h-px bg-border" />

          <div className="space-y-2">
            <span className="block font-medium text-sm">
              {t('settings.terminal.shortcuts.title')}
            </span>
            <p className="text-muted-foreground text-xs">
              {t('settings.terminal.shortcuts.savedOnServer')}
            </p>
            <TerminalShortcutsEditor />
          </div>
        </>
      )}
    </div>
  );
}
