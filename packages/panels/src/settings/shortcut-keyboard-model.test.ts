import { describe, expect, test } from 'bun:test';
import { keyEventToTerminalSequence } from '@vibeterm/terminal-ui';

import {
  BOTTOM_ACTION_ROW,
  INITIAL_KEYBOARD_STATE,
  INITIAL_MODIFIERS,
  type ModifierState,
  PAGE_ROWS,
  encodeShortcutChord,
  keyDisplayLabel,
  previewKeycaps,
  shortcutKeyboardReducer,
} from './shortcut-keyboard-model';

function mods(overrides: Partial<ModifierState> = {}): ModifierState {
  return { ...INITIAL_MODIFIERS, ...overrides };
}

describe('encodeShortcutChord', () => {
  test('常见合法快捷键与底层终端编码器输出完全一致', () => {
    expect(encodeShortcutChord('c', mods({ ctrl: true }))).toEqual({
      label: 'CTRL-C',
      payload: '\x03',
    });
    expect(encodeShortcutChord('[', mods({ ctrl: true }))).toEqual({
      label: 'CTRL-[',
      payload: '\x1b',
    });
    expect(encodeShortcutChord('|', mods())).toEqual({
      label: '|',
      payload: '|',
    });
    expect(encodeShortcutChord('Tab', mods({ shift: true }))).toEqual({
      label: 'SHIFT-Tab',
      payload: '\x1b[Z',
    });
    expect(encodeShortcutChord('Enter', mods({ shift: true }))).toEqual({
      label: 'SHIFT-Enter',
      payload: '\x1b[13;2u',
    });
    expect(encodeShortcutChord('Enter', mods({ alt: true }))).toEqual({
      label: 'ALT-Enter',
      payload: '\x1b\r',
    });
    expect(encodeShortcutChord('ArrowUp', mods({ ctrl: true, shift: true }))).toEqual(
      keyEventToTerminalSequence({ key: 'ArrowUp', ctrlKey: true, shiftKey: true })
    );
    expect(encodeShortcutChord('F5', mods())).toEqual({
      label: 'F5',
      payload: '\x1b[15~',
    });
  });

  test('Shift 作用于可打印键时按真实键盘规则换档', () => {
    expect(encodeShortcutChord('c', mods({ shift: true }))).toEqual({ label: 'C', payload: 'C' });
    expect(encodeShortcutChord('1', mods({ shift: true }))).toEqual({ label: '!', payload: '!' });
    expect(encodeShortcutChord('\\', mods({ shift: true }))).toEqual({ label: '|', payload: '|' });
    expect(encodeShortcutChord('|', mods({ shift: true }))).toEqual({ label: '\\', payload: '\\' });
    expect(encodeShortcutChord('@', mods({ shift: true }))).toEqual({ label: '2', payload: '2' });
    expect(encodeShortcutChord('-', mods({ shift: true }))).toEqual({ label: '_', payload: '_' });
    expect(encodeShortcutChord('-', mods({ ctrl: true, shift: true }))).toEqual({
      label: 'CTRL-SHIFT-_',
      payload: '\x1f',
    });
    expect(encodeShortcutChord('c', mods({ alt: true, shift: true }))).toEqual({
      label: 'ALT-SHIFT-C',
      payload: '\x1bC',
    });
  });

  test('拒绝不可表示组合以及编码器会静默忽略修饰键的组合', () => {
    const unsupported: Array<[string, ModifierState]> = [
      ['1', mods({ ctrl: true })],
      ['|', mods({ ctrl: true })],
      ['c', mods({ ctrl: true, alt: true })],
      ['c', mods({ ctrl: true, shift: true })],
      ['[', mods({ ctrl: true, alt: true })],
      ['F5', mods({ ctrl: true })],
      ['F1', mods({ alt: true })],
      ['F12', mods({ shift: true })],
      ['Enter', mods({ ctrl: true })],
      ['Tab', mods({ ctrl: true })],
      ['Escape', mods({ ctrl: true })],
      ['Backspace', mods({ ctrl: true })],
      [' ', mods({ ctrl: true })],
      ['Escape', mods({ shift: true })],
      ['Backspace', mods({ shift: true })],
      [' ', mods({ shift: true })],
      ['Enter', mods({ alt: true, shift: true })],
      ['Tab', mods({ ctrl: true, shift: true })],
      ['@', mods({ ctrl: true, shift: true })],
    ];

    for (const [key, modifierState] of unsupported) {
      expect(encodeShortcutChord(key, modifierState)).toBeNull();
    }
  });
});

describe('shortcutKeyboardReducer', () => {
  test('支持选键、切换修饰键、切页、清空与关闭重置', () => {
    let state = shortcutKeyboardReducer(INITIAL_KEYBOARD_STATE, {
      type: 'setPage',
      page: 'symbols',
    });
    state = shortcutKeyboardReducer(state, { type: 'toggleModifier', modifier: 'ctrl' });
    state = shortcutKeyboardReducer(state, { type: 'selectKey', key: '[' });
    expect(state).toEqual({
      page: 'symbols',
      selectedKey: '[',
      mods: { ctrl: true, alt: false, shift: false },
    });

    const cleared = shortcutKeyboardReducer(state, { type: 'clear' });
    expect(cleared).toEqual({
      page: 'symbols',
      selectedKey: null,
      mods: INITIAL_MODIFIERS,
    });

    const reset = shortcutKeyboardReducer(state, { type: 'reset' });
    expect(reset).toEqual(INITIAL_KEYBOARD_STATE);
  });
});

describe('previewKeycaps 与键面布局', () => {
  test('预览键帽清晰可读，纯 Shift 可打印字符不冗余显示 Shift', () => {
    expect(previewKeycaps(INITIAL_KEYBOARD_STATE)).toEqual([]);
    expect(
      previewKeycaps({ page: 'letters', selectedKey: 'c', mods: mods({ ctrl: true }) })
    ).toEqual(['Ctrl', 'C']);
    expect(
      previewKeycaps({ page: 'letters', selectedKey: 'c', mods: mods({ shift: true }) })
    ).toEqual(['C']);
    expect(
      previewKeycaps({ page: 'letters', selectedKey: 'Tab', mods: mods({ shift: true }) })
    ).toEqual(['Shift', 'Tab']);
    expect(
      previewKeycaps({
        page: 'navigation',
        selectedKey: 'ArrowUp',
        mods: mods({ ctrl: true, shift: true }),
      })
    ).toEqual(['Ctrl', 'Shift', '↑']);
  });

  test('每页加底栏的 rawKey 唯一且覆盖必需键位', () => {
    for (const page of ['letters', 'symbols', 'navigation'] as const) {
      const keys = [...PAGE_ROWS[page], BOTTOM_ACTION_ROW].flatMap((row) =>
        row.keys.map((k) => k.rawKey)
      );
      expect(new Set(keys).size).toBe(keys.length);
    }

    const symbolSpecs = PAGE_ROWS.symbols.flatMap((r) => r.keys);
    const symbolKeys = symbolSpecs.map((k) => k.rawKey);
    expect(symbolKeys).toContain('[');
    expect(symbolKeys).toContain('|');

    for (const shift of [false, true]) {
      const labels = symbolSpecs.map((spec) => keyDisplayLabel(spec, shift));
      expect(new Set(labels).size).toBe(labels.length);
    }

    expect(keyDisplayLabel({ rawKey: 'c', label: 'c' }, true)).toBe('C');
    expect(keyDisplayLabel({ rawKey: '1', label: '1' }, true)).toBe('!');
    expect(keyDisplayLabel({ rawKey: 'ArrowUp', label: '↑' }, true)).toBe('↑');
  });
});
