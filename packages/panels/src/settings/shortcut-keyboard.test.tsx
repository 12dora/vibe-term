import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';

import { ShortcutKeyboardBody } from './shortcut-keyboard';
import {
  INITIAL_KEYBOARD_STATE,
  INITIAL_MODIFIERS,
  type ShortcutKeyboardState,
} from './shortcut-keyboard-model';

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: {
    en: {
      translation: {
        settings: {
          terminal: {
            shortcuts: {
              add: 'Add',
              keyboard: {
                title: 'Shortcut keyboard',
                reset: 'Reset',
                placeholder: 'Pick a key',
                unsupported: 'Unsupported shortcut',
                apply: 'Apply',
              },
            },
          },
        },
      },
    },
  },
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

function renderBody(state: ShortcutKeyboardState, editing = false): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <ShortcutKeyboardBody
        state={state}
        editing={editing}
        dispatch={() => undefined}
        onConfirm={() => undefined}
      />
    </I18nextProvider>
  );
}

function buttonTag(html: string, testId: string): string {
  const marker = `data-testid="${testId}"`;
  const idx = html.indexOf(marker);
  expect(idx).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<button', idx);
  const end = html.indexOf('>', idx);
  return html.slice(start, end + 1);
}

/** 分页切换是单选条：testid 落在 role=radio 的元素上。 */
function pageTag(html: string, page: string): string {
  return (
    html.match(new RegExp(`<div[^>]*data-testid="shortcut-keyboard-${page}"[^>]*>`))?.[0] ?? ''
  );
}

describe('ShortcutKeyboardBody', () => {
  test('默认渲染字母页、修饰键开关、分页切换、直达操作键与禁用的确认按钮', () => {
    const html = renderBody(INITIAL_KEYBOARD_STATE, false);

    expect(html).toContain('Pick a key');
    expect(buttonTag(html, 'shortcut-keyboard-ctrl')).toContain('aria-pressed="false"');
    expect(buttonTag(html, 'shortcut-keyboard-alt')).toContain('aria-pressed="false"');
    expect(buttonTag(html, 'shortcut-keyboard-shift')).toContain('aria-pressed="false"');
    expect(pageTag(html, 'letters')).toContain('aria-checked="true"');
    expect(pageTag(html, 'symbols')).toContain('aria-checked="false"');
    expect(pageTag(html, 'navigation')).toContain('aria-checked="false"');
    expect(buttonTag(html, 'shortcut-keyboard-reset')).toContain('disabled=""');
    expect(buttonTag(html, 'shortcut-keyboard-confirm')).toContain('disabled=""');
    expect(html).toContain('>Add<');

    for (const rawKey of ['q', 'c', 'm', 'Backspace', 'Escape', 'Tab', ' ', 'Enter']) {
      expect(html).toContain(`data-testid="shortcut-key-${rawKey}"`);
    }
  });

  test('选中合法组合后启用确认按钮，并按 editing 切换 Add / Apply 文案', () => {
    const state: ShortcutKeyboardState = {
      page: 'letters',
      selectedKey: 'c',
      mods: { ...INITIAL_MODIFIERS, ctrl: true },
    };

    const addHtml = renderBody(state, false);
    expect(buttonTag(addHtml, 'shortcut-keyboard-ctrl')).toContain('aria-pressed="true"');
    expect(buttonTag(addHtml, 'shortcut-key-c')).toContain('aria-pressed="true"');
    expect(buttonTag(addHtml, 'shortcut-keyboard-confirm')).not.toMatch(/\sdisabled=""/);
    expect(buttonTag(addHtml, 'shortcut-keyboard-reset')).not.toMatch(/\sdisabled=""/);
    expect(addHtml).toContain('<kbd');
    expect(addHtml).toContain('>Ctrl<');
    expect(addHtml).toContain('>C<');
    expect(addHtml).toContain('>Add<');

    const editHtml = renderBody(state, true);
    expect(editHtml).toContain('>Apply<');
  });

  test('Shift 开启时字母 testid 保持小写，键面按真实键盘显示大写', () => {
    const html = renderBody({
      page: 'letters',
      selectedKey: null,
      mods: { ...INITIAL_MODIFIERS, shift: true },
    });
    expect(html).toContain('data-testid="shortcut-key-c"');
    expect(html).not.toContain('data-testid="shortcut-key-C"');
    expect(html).toMatch(/data-testid="shortcut-key-c"[^>]*><span[^>]*>C<\/span><\/button>/);
  });

  test('不可表示的组合显示 unsupported 提示且禁用确认按钮', () => {
    const html = renderBody({
      page: 'navigation',
      selectedKey: 'F5',
      mods: { ...INITIAL_MODIFIERS, ctrl: true },
    });
    expect(html).toContain('Unsupported shortcut');
    expect(buttonTag(html, 'shortcut-keyboard-confirm')).toContain('disabled=""');
  });

  test('符号页与导航页渲染必需键位与正确 testid', () => {
    const symbolsHtml = renderBody({
      page: 'symbols',
      selectedKey: null,
      mods: INITIAL_MODIFIERS,
    });
    for (const rawKey of ['1', '0', '[', ']', '\\', '|', '@', '^', '_', '?']) {
      expect(symbolsHtml).toContain(`data-testid="shortcut-key-${rawKey}"`);
    }

    const navHtml = renderBody({
      page: 'navigation',
      selectedKey: null,
      mods: INITIAL_MODIFIERS,
    });
    for (const rawKey of [
      'F1',
      'F12',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Insert',
      'Delete',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Backspace',
    ]) {
      expect(navHtml).toContain(`data-testid="shortcut-key-${rawKey}"`);
    }
  });
});
