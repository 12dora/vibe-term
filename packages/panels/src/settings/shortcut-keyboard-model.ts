import {
  type CapturedShortcut,
  type KeyChord,
  keyEventToTerminalSequence,
} from '@vibeterm/terminal-ui';

export type KeyboardPage = 'letters' | 'symbols' | 'navigation';
export type ModifierKey = 'ctrl' | 'alt' | 'shift';

export interface ModifierState {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface ShortcutKeyboardState {
  page: KeyboardPage;
  selectedKey: string | null;
  mods: ModifierState;
}

export type ShortcutKeyboardAction =
  | { type: 'selectKey'; key: string }
  | { type: 'toggleModifier'; modifier: ModifierKey }
  | { type: 'setPage'; page: KeyboardPage }
  | { type: 'clear' }
  | { type: 'reset' };

export interface VirtualKeySpec {
  rawKey: string;
  label: string;
  ariaLabel?: string;
  flex?: number;
  tone?: 'char' | 'action' | 'arrow';
  icon?: 'backspace' | 'enter';
}

export interface KeyRowSpec {
  id: string;
  keys: readonly VirtualKeySpec[];
  stagger?: 'home' | 'bottom';
}

export const INITIAL_MODIFIERS: ModifierState = {
  ctrl: false,
  alt: false,
  shift: false,
};

export const INITIAL_KEYBOARD_STATE: ShortcutKeyboardState = {
  page: 'letters',
  selectedKey: null,
  mods: INITIAL_MODIFIERS,
};

export const MODIFIER_OPTIONS: readonly { id: ModifierKey; label: string }[] = [
  { id: 'ctrl', label: 'Ctrl' },
  { id: 'alt', label: 'Alt' },
  { id: 'shift', label: 'Shift' },
];

export const PAGE_OPTIONS: readonly { id: KeyboardPage; label: string }[] = [
  { id: 'letters', label: 'ABC' },
  { id: 'symbols', label: '123 #+' },
  { id: 'navigation', label: 'F1–F12' },
];

const SHIFT_PRINTABLE_MAP: Record<string, string> = {
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '`': '~',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
};

const UNSHIFT_PRINTABLE_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(SHIFT_PRINTABLE_MAP).map(([base, shifted]): [string, string] => [shifted, base])
);

const SPECIAL_PREVIEW_LABELS: Record<string, string> = {
  Escape: 'Esc',
  Tab: 'Tab',
  ' ': 'Space',
  Enter: 'Enter',
  Backspace: 'Backspace',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Insert: 'Ins',
  Delete: 'Del',
};

function charKeys(chars: readonly string[]): VirtualKeySpec[] {
  return chars.map((ch) => ({ rawKey: ch, label: ch }));
}

export const PAGE_ROWS: Record<KeyboardPage, readonly KeyRowSpec[]> = {
  letters: [
    { id: 'qwerty-1', keys: charKeys(['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p']) },
    {
      id: 'qwerty-2',
      stagger: 'home',
      keys: charKeys(['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l']),
    },
    {
      id: 'qwerty-3',
      stagger: 'bottom',
      keys: [
        ...charKeys(['z', 'x', 'c', 'v', 'b', 'n', 'm']),
        {
          rawKey: 'Backspace',
          label: '⌫',
          ariaLabel: 'Backspace',
          flex: 1.5,
          tone: 'action',
          icon: 'backspace',
        },
      ],
    },
  ],
  symbols: [
    { id: 'sym-1', keys: charKeys(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']) },
    { id: 'sym-2', keys: charKeys(['`', '-', '=', '[', ']', '\\', ';', "'", ',', '.']) },
    { id: 'sym-3', keys: charKeys(['/', '|', '~', '_', '@', '^', '?', ':', '#', '$']) },
  ],
  navigation: [
    { id: 'nav-f1', keys: charKeys(['F1', 'F2', 'F3', 'F4', 'F5', 'F6']) },
    { id: 'nav-f2', keys: charKeys(['F7', 'F8', 'F9', 'F10', 'F11', 'F12']) },
    {
      id: 'nav-edit',
      keys: [
        { rawKey: 'Home', label: 'Home', tone: 'action' },
        { rawKey: 'End', label: 'End', tone: 'action' },
        { rawKey: 'PageUp', label: 'PgUp', ariaLabel: 'PageUp', tone: 'action' },
        { rawKey: 'PageDown', label: 'PgDn', ariaLabel: 'PageDown', tone: 'action' },
        { rawKey: 'Insert', label: 'Ins', ariaLabel: 'Insert', tone: 'action' },
        { rawKey: 'Delete', label: 'Del', ariaLabel: 'Delete', tone: 'action' },
        {
          rawKey: 'Backspace',
          label: '⌫',
          ariaLabel: 'Backspace',
          tone: 'action',
          icon: 'backspace',
        },
      ],
    },
  ],
};

export const ARROW_ROW: KeyRowSpec = {
  id: 'arrows',
  keys: [
    { rawKey: 'ArrowLeft', label: '←', ariaLabel: 'ArrowLeft', tone: 'arrow' },
    { rawKey: 'ArrowUp', label: '↑', ariaLabel: 'ArrowUp', tone: 'arrow' },
    { rawKey: 'ArrowDown', label: '↓', ariaLabel: 'ArrowDown', tone: 'arrow' },
    { rawKey: 'ArrowRight', label: '→', ariaLabel: 'ArrowRight', tone: 'arrow' },
  ],
};

export const BOTTOM_ACTION_ROW: KeyRowSpec = {
  id: 'bottom-actions',
  keys: [
    { rawKey: 'Escape', label: 'Esc', ariaLabel: 'Escape', flex: 1.2, tone: 'action' },
    { rawKey: 'Tab', label: 'Tab', flex: 1.2, tone: 'action' },
    { rawKey: ' ', label: 'Space', ariaLabel: 'Space', flex: 3.4, tone: 'char' },
    { rawKey: 'Enter', label: 'Enter', flex: 1.8, tone: 'action', icon: 'enter' },
  ],
};

export function shortcutKeyboardReducer(
  state: ShortcutKeyboardState,
  action: ShortcutKeyboardAction
): ShortcutKeyboardState {
  switch (action.type) {
    case 'selectKey':
      return { ...state, selectedKey: action.key };
    case 'toggleModifier':
      return {
        ...state,
        mods: { ...state.mods, [action.modifier]: !state.mods[action.modifier] },
      };
    case 'setPage':
      return state.page === action.page ? state : { ...state, page: action.page };
    case 'clear':
      return { ...state, selectedKey: null, mods: INITIAL_MODIFIERS };
    case 'reset':
      return INITIAL_KEYBOARD_STATE;
  }
}

export function resolveEffectiveKey(rawKey: string, shift: boolean): string {
  if (!shift) return rawKey;
  if (/^[a-z]$/.test(rawKey)) return rawKey.toUpperCase();
  return SHIFT_PRINTABLE_MAP[rawKey] ?? UNSHIFT_PRINTABLE_MAP[rawKey] ?? rawKey;
}

export function buildKeyChord(rawKey: string, mods: ModifierState): KeyChord {
  return {
    key: resolveEffectiveKey(rawKey, mods.shift),
    ctrlKey: mods.ctrl,
    altKey: mods.alt,
    shiftKey: mods.shift,
  };
}

/**
 * 经由既有终端编码器编码，并剔除被编码器静默忽略修饰键的组合：
 * 若移除任一已激活修饰键后得到的终端序列完全相同，说明该修饰键未参与编码，视为不可表示。
 */
export function encodeShortcutChord(rawKey: string, mods: ModifierState): CapturedShortcut | null {
  const encoded = keyEventToTerminalSequence(buildKeyChord(rawKey, mods));
  if (!encoded) return null;

  const activeMods: ModifierKey[] = [];
  if (mods.ctrl) activeMods.push('ctrl');
  if (mods.alt) activeMods.push('alt');
  if (mods.shift) activeMods.push('shift');

  for (const mod of activeMods) {
    const without = keyEventToTerminalSequence(buildKeyChord(rawKey, { ...mods, [mod]: false }));
    if (without && without.payload === encoded.payload) {
      return null;
    }
  }

  return encoded;
}

export function hasActiveSelection(state: ShortcutKeyboardState): boolean {
  return state.selectedKey !== null || state.mods.ctrl || state.mods.alt || state.mods.shift;
}

export function keyDisplayLabel(spec: VirtualKeySpec, shift: boolean): string {
  if (spec.rawKey.length === 1 && spec.rawKey !== ' ') {
    return resolveEffectiveKey(spec.rawKey, shift);
  }
  return spec.label;
}

function previewMainKeyLabel(rawKey: string, mods: ModifierState): string {
  const special = SPECIAL_PREVIEW_LABELS[rawKey];
  if (special) return special;
  if (/^[a-z]$/.test(rawKey) && (mods.ctrl || mods.alt || mods.shift)) {
    return rawKey.toUpperCase();
  }
  return resolveEffectiveKey(rawKey, mods.shift);
}

export function previewKeycaps(state: ShortcutKeyboardState): string[] {
  const caps: string[] = [];
  const { ctrl, alt, shift } = state.mods;
  const rawKey = state.selectedKey;
  const effectiveKey = rawKey !== null ? resolveEffectiveKey(rawKey, shift) : null;
  const shiftConsumedByChar = shift && rawKey !== null && !ctrl && !alt && effectiveKey !== rawKey;

  if (ctrl) caps.push('Ctrl');
  if (alt) caps.push('Alt');
  if (shift && !shiftConsumedByChar) caps.push('Shift');
  if (rawKey !== null) caps.push(previewMainKeyLabel(rawKey, state.mods));
  return caps;
}
