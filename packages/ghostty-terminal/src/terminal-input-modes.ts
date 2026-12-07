import { keyboardEventToGhosttyMods } from './ghostty-wasm';
import {
  GHOSTTY_MODE_ALT_SCREEN,
  GHOSTTY_MODE_ALT_SCREEN_LEGACY,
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
  MOUSE_TRACKING_MODES,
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

export interface OutputModeEffect {
  /** 本段写入后生效的鼠标跟踪协议：null 表示本段没有动它，0 表示关闭，其余为 DEC 模式号 */
  protocol: number | null;
  /** 本段离开了备用屏（47/1047/1049 DECRST 或 RIS），且之后没有再开启鼠标跟踪 */
  leftAltScreen: boolean;
}

const ESC = 0x1b;
const CAN = 0x18;
const SUB = 0x1a;
const MAX_PARAM = 99_999;
const ALT_SCREEN_MODES: readonly number[] = [
  GHOSTTY_MODE_ALT_SCREEN_LEGACY,
  GHOSTTY_MODE_ALT_SCREEN,
  GHOSTTY_MODE_ALT_SCREEN_SAVE,
];

enum ScanState {
  Ground = 0,
  Escape = 1,
  EscapeIntermediate = 2,
  CsiEntry = 3,
  CsiParam = 4,
  CsiIgnore = 5,
}

function firstEscape(data: string | Uint8Array): number {
  return typeof data === 'string' ? data.indexOf('\x1b') : data.indexOf(ESC);
}

/**
 * 跟着 VT 流扫出鼠标跟踪模式（9/1000/1002/1003）与离开备用屏的净效果。
 *
 * 内核逐位独立记录这四个模式，而 xterm 语义是互斥的单一协议：DECSET 任一个即切换到它，
 * DECRST 任一个即整体关闭（xterm.js InputHandler setModePrivate/resetModePrivate 的
 * activeProtocol 赋值）。只看写入后的位图分不出同一段里的先后，也看不到对非当前协议的
 * DECRST，所以按字节顺序跟踪；跨 write 拆开的序列由常驻状态接上。ESC 在任何状态下都
 * 重新开始一个序列，CAN/SUB 中止序列，与 DEC ANSI 解析器一致。
 */
export class OutputModeScanner {
  private state = ScanState.Ground;
  private privateMarker = false;
  private param = 0;
  private params: number[] = [];
  private protocol: number | null = null;
  private leftAltScreen = false;
  private touched = false;

  reset(): void {
    this.state = ScanState.Ground;
    this.params = [];
    this.param = 0;
    this.privateMarker = false;
  }

  scan(data: string | Uint8Array): OutputModeEffect | null {
    let index = 0;
    if (this.state === ScanState.Ground) {
      index = firstEscape(data);
      if (index < 0) return null;
    }
    this.protocol = null;
    this.leftAltScreen = false;
    this.touched = false;
    const length = typeof data === 'string' ? data.length : data.byteLength;
    if (typeof data === 'string') {
      for (; index < length; index += 1) this.step(data.charCodeAt(index));
    } else {
      for (; index < length; index += 1) this.step(data[index] as number);
    }
    return this.touched ? { protocol: this.protocol, leftAltScreen: this.leftAltScreen } : null;
  }

  private step(code: number): void {
    if (code === ESC) {
      this.state = ScanState.Escape;
      return;
    }
    if (code === CAN || code === SUB) {
      this.state = ScanState.Ground;
      return;
    }
    switch (this.state) {
      case ScanState.Ground:
        return;
      case ScanState.Escape:
        this.escape(code);
        return;
      case ScanState.EscapeIntermediate:
        this.escapeIntermediate(code);
        return;
      case ScanState.CsiEntry:
        this.csiEntry(code);
        return;
      case ScanState.CsiParam:
        this.csiParam(code);
        return;
      case ScanState.CsiIgnore:
        this.csiIgnore(code);
        return;
    }
  }

  private escapeIntermediate(code: number): void {
    if (code >= 0x30 && code <= 0x7e) this.state = ScanState.Ground;
  }

  private csiEntry(code: number): void {
    this.state = ScanState.CsiParam;
    if (code === 0x3f) {
      this.privateMarker = true;
      return;
    }
    this.csiParam(code);
  }

  private csiIgnore(code: number): void {
    if (code >= 0x40 && code <= 0x7e) this.state = ScanState.Ground;
  }

  private escape(code: number): void {
    if (code === 0x5b) {
      this.state = ScanState.CsiEntry;
      this.privateMarker = false;
      this.param = 0;
      this.params = [];
      return;
    }
    if (code >= 0x20 && code <= 0x2f) {
      this.state = ScanState.EscapeIntermediate;
      return;
    }
    this.state = ScanState.Ground;
    // RIS：内核整体复位，鼠标跟踪关闭、回到主屏
    if (code === 0x63) this.record(0, false);
  }

  private csiParam(code: number): void {
    if (code >= 0x30 && code <= 0x39) {
      this.param = Math.min(MAX_PARAM, this.param * 10 + (code - 0x30));
      return;
    }
    if (code === 0x3b) {
      this.params.push(this.param);
      this.param = 0;
      return;
    }
    if (code >= 0x40 && code <= 0x7e) {
      this.state = ScanState.Ground;
      this.params.push(this.param);
      if (this.privateMarker && (code === 0x68 || code === 0x6c)) {
        this.decMode(this.params, code === 0x68);
      }
      return;
    }
    // C0 控制符在 CSI 内照常执行、不打断序列；其余（中间字节、冒号、后置私有标记）都不是模式设置
    if (code < 0x20 || code === 0x7f) return;
    this.state = ScanState.CsiIgnore;
  }

  private decMode(params: readonly number[], enabled: boolean): void {
    for (const mode of params) {
      if (MOUSE_TRACKING_MODES.includes(mode)) {
        this.record(enabled ? mode : 0, enabled ? false : this.leftAltScreen);
      } else if (!enabled && ALT_SCREEN_MODES.includes(mode)) {
        this.touched = true;
        this.leftAltScreen = true;
      }
    }
  }

  private record(protocol: number, leftAltScreen: boolean): void {
    this.touched = true;
    this.protocol = protocol;
    this.leftAltScreen = leftAltScreen;
  }
}
