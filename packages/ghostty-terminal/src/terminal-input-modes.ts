import { keyboardEventToGhosttyMods } from './ghostty-wasm';
import {
  GHOSTTY_MODE_ALT_SCREEN,
  GHOSTTY_MODE_ALT_SCREEN_SAVE,
  GHOSTTY_MODE_ALT_SCROLL,
  GHOSTTY_MODE_ANY_MOUSE,
  GHOSTTY_MODE_BUTTON_MOUSE,
  GHOSTTY_MODE_NORMAL_MOUSE,
  GHOSTTY_MODE_SGR_MOUSE,
  GHOSTTY_MODE_SGR_PIXELS_MOUSE,
  GHOSTTY_MODE_URXVT_MOUSE,
  GHOSTTY_MODE_UTF8_MOUSE,
  GHOSTTY_MODE_X10_MOUSE,
} from './terminal-constants';
import type { GhosttyTerminalModeSnapshot } from './types';

// 模式快照的字段 ↔ DEC 私有模式号映射；export/restore 共用，顺序即 restore 的下发顺序。
export const MODE_SNAPSHOT_FIELDS: ReadonlyArray<
  readonly [keyof GhosttyTerminalModeSnapshot, number]
> = [
  ['mouseX10', GHOSTTY_MODE_X10_MOUSE],
  ['mouseNormal', GHOSTTY_MODE_NORMAL_MOUSE],
  ['mouseButton', GHOSTTY_MODE_BUTTON_MOUSE],
  ['mouseAny', GHOSTTY_MODE_ANY_MOUSE],
  ['mouseUtf8', GHOSTTY_MODE_UTF8_MOUSE],
  ['mouseSgr', GHOSTTY_MODE_SGR_MOUSE],
  ['mouseSgrPixels', GHOSTTY_MODE_SGR_PIXELS_MOUSE],
  ['mouseUrxvt', GHOSTTY_MODE_URXVT_MOUSE],
  ['altScroll', GHOSTTY_MODE_ALT_SCROLL],
  ['altScreen1047', GHOSTTY_MODE_ALT_SCREEN],
  ['altScreen1049', GHOSTTY_MODE_ALT_SCREEN_SAVE],
];

export function pointerLikeEventToGhosttyMods(event: {
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): number {
  return keyboardEventToGhosttyMods({
    shiftKey: Boolean(event.shiftKey),
    ctrlKey: Boolean(event.ctrlKey),
    altKey: Boolean(event.altKey),
    metaKey: Boolean(event.metaKey),
    getModifierState: () => false,
  } as unknown as KeyboardEvent);
}

// 无 keydown 的输入意图（如 Android beforeinput 的删除）合成的等价 KeyboardEvent。
export function syntheticKeyboardEvent(code: string): KeyboardEvent {
  return {
    code,
    key: code,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    getModifierState: () => false,
  } as unknown as KeyboardEvent;
}
