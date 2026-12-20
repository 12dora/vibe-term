import { afterEach, describe, expect, test } from 'bun:test';
import { I18N_RESOURCES } from '@vibeterm/shared';
import i18next from 'i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';

import { ShortcutAddPanel, createHardwareCaptureHandlers } from './shortcut-add-panel';
import type { ShortcutAddFormModel } from './use-terminal-shortcuts-editor';

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

interface StubGlobals {
  window?: unknown;
}

const globals = globalThis as unknown as StubGlobals;
const savedWindow = globals.window;

afterEach(() => {
  globals.window = savedWindow;
});

function setEnvironment(options: { innerWidth: number; touch: boolean }): void {
  const view: Record<string, unknown> = { innerWidth: options.innerWidth };
  if (options.touch) {
    view.ontouchstart = null;
  }
  globals.window = view;
}

function createForm(overrides: Partial<ShortcutAddFormModel> = {}): ShortcutAddFormModel {
  return {
    capturing: false,
    setCapturing: () => undefined,
    onCaptureKeyDown: () => undefined,
    advancedOpen: false,
    toggleAdvanced: () => undefined,
    manualLabel: '',
    setManualLabel: () => undefined,
    manualPayload: '',
    setManualPayload: () => undefined,
    addManual: () => undefined,
    ...overrides,
  };
}

function renderPanel(form: ShortcutAddFormModel): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <ShortcutAddPanel
        form={form}
        onAddAction={() => undefined}
        onOpenKeyboard={() => undefined}
      />
    </I18nextProvider>
  );
}

describe('ShortcutAddPanel', () => {
  test('桌面端保留按键捕获区并提供虚拟键盘图标入口', () => {
    setEnvironment({ innerWidth: 1280, touch: false });
    const html = renderPanel(createForm());

    expect(html).toContain('data-testid="shortcut-capture-input"');
    expect(html).toContain(i18n.t('settings.terminal.shortcuts.captureHint'));

    const openBtnTag =
      html.match(/<button[^>]*data-testid="shortcut-keyboard-open"[^>]*>/)?.[0] ?? '';
    expect(openBtnTag).toContain(
      `aria-label="${i18n.t('settings.terminal.shortcuts.keyboard.open')}"`
    );
  });

  test('手机窄屏与平板触屏主入口以按钮呈现选择按键并保留 shortcut-capture-input', () => {
    for (const env of [
      { innerWidth: 390, touch: false },
      { innerWidth: 1280, touch: true },
    ]) {
      setEnvironment(env);
      const html = renderPanel(createForm());

      const captureTag =
        html.match(/<button[^>]*data-testid="shortcut-capture-input"[^>]*>/)?.[0] ?? '';
      expect(captureTag).toContain('type="button"');
      expect(html).toContain(i18n.t('settings.terminal.shortcuts.keyboard.open'));
      expect(html).not.toContain(i18n.t('settings.terminal.shortcuts.captureHint'));
      expect(html).not.toContain('data-testid="shortcut-keyboard-open"');
      expect(html).not.toContain('data-testid="shortcut-hardware-capture-input"');
    }
  });

  test('窄屏与触屏展开高级选项后提供独立实体键盘捕获入口且不影响主入口', () => {
    for (const env of [
      { innerWidth: 390, touch: false },
      { innerWidth: 1280, touch: true },
    ]) {
      setEnvironment(env);
      const idleHtml = renderPanel(createForm({ advancedOpen: true, capturing: false }));

      const primaryTag =
        idleHtml.match(/<button[^>]*data-testid="shortcut-capture-input"[^>]*>/)?.[0] ?? '';
      expect(primaryTag).toContain('type="button"');
      expect(idleHtml).toContain(i18n.t('settings.terminal.shortcuts.keyboard.open'));

      const hardwareTag =
        idleHtml.match(/<button[^>]*data-testid="shortcut-hardware-capture-input"[^>]*>/)?.[0] ??
        '';
      expect(hardwareTag).toContain('type="button"');
      expect(hardwareTag).toContain('aria-pressed="false"');
      expect(idleHtml).toContain(i18n.t('settings.terminal.shortcuts.captureHint'));

      const capturingHtml = renderPanel(createForm({ advancedOpen: true, capturing: true }));
      const activeHardwareTag =
        capturingHtml.match(
          /<button[^>]*data-testid="shortcut-hardware-capture-input"[^>]*>/
        )?.[0] ?? '';
      expect(activeHardwareTag).toContain('aria-pressed="true"');
      expect(capturingHtml).toContain(i18n.t('settings.terminal.shortcuts.capturePrompt'));
    }
  });

  test('桌面端展开高级选项时不重复渲染实体键盘捕获按钮', () => {
    setEnvironment({ innerWidth: 1280, touch: false });
    const html = renderPanel(createForm({ advancedOpen: true, capturing: true }));

    const captureTag =
      html.match(/<button[^>]*data-testid="shortcut-capture-input"[^>]*>/)?.[0] ?? '';
    expect(captureTag).toContain('aria-pressed="true"');
    expect(html).toContain(i18n.t('settings.terminal.shortcuts.capturePrompt'));
    expect(html).not.toContain('data-testid="shortcut-hardware-capture-input"');
  });

  test('实体键盘捕获需显式点击激活，未捕获时不拦截按键，再次点击或失焦退出', () => {
    const captureStates: boolean[] = [];
    const onCaptureKeyDown: ShortcutAddFormModel['onCaptureKeyDown'] = () => undefined;
    const setCapturing = (next: boolean) => {
      captureStates.push(next);
    };

    const idleHandlers = createHardwareCaptureHandlers({
      capturing: false,
      setCapturing,
      onCaptureKeyDown,
    });
    expect('onFocus' in idleHandlers).toBe(false);
    expect(idleHandlers.onKeyDown).toBeUndefined();

    let focused = 0;
    idleHandlers.onClick({
      currentTarget: {
        focus: () => {
          focused += 1;
        },
      },
    });
    expect(focused).toBe(1);
    expect(captureStates).toEqual([true]);

    const activeHandlers = createHardwareCaptureHandlers({
      capturing: true,
      setCapturing,
      onCaptureKeyDown,
    });
    expect(activeHandlers.onKeyDown).toBe(onCaptureKeyDown);

    activeHandlers.onClick({
      currentTarget: {
        focus: () => {
          focused += 1;
        },
      },
    });
    expect(focused).toBe(1);
    expect(captureStates).toEqual([true, false]);

    activeHandlers.onBlur();
    expect(captureStates).toEqual([true, false, false]);
  });
});
