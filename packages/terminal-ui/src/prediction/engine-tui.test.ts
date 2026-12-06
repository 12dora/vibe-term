import { describe, expect, test } from 'bun:test';
import type { PredictionCell, PredictionFrame } from 'ghostty-terminal';
import { PREDICTION_MIN_EXPIRY_MS, anchoredFrame, createPredictionEngine } from './engine';

type Flags = Partial<
  Pick<
    PredictionFrame,
    'altScreen' | 'mouseReporting' | 'synchronizedOutput' | 'viewportAtBottom' | 'appCursor'
  >
> & { visible?: boolean; passwordInput?: boolean };

/** 单行屏幕：cells 按列存字，cursor 为真实光标列 */
class Screen {
  cells = new Map<number, string>();
  cursor = { row: 0, col: 0 };
  flags: Flags = {};

  write(text: string): void {
    for (const char of text) {
      this.cells.set(this.cursor.col, char);
      this.cursor.col += 1;
    }
  }

  frame(): PredictionFrame {
    const { flags } = this;
    const visible = flags.visible ?? true;
    return {
      cols: 40,
      rows: 4,
      cursor: { ...this.cursor, visible, passwordInput: flags.passwordInput ?? false },
      altScreen: flags.altScreen ?? false,
      mouseReporting: flags.mouseReporting ?? false,
      synchronizedOutput: flags.synchronizedOutput ?? false,
      appCursor: visible ? null : (flags.appCursor ?? null),
      viewportAtBottom: flags.viewportAtBottom ?? true,
      viewportTop: 0,
      generation: 1,
      cellAt: (row, col): PredictionCell | null => {
        const text = row === 0 ? this.cells.get(col) : undefined;
        return text === undefined ? null : { text, wide: false };
      },
    };
  }
}

function setup(flags: Flags = {}) {
  let clock = 1_000;
  const screen = new Screen();
  screen.flags = flags;
  const engine = createPredictionEngine({ textWidth: () => 1, now: () => clock });
  return {
    screen,
    engine,
    advance(ms: number) {
      clock += ms;
    },
    type(data: string) {
      engine.onInput(data, screen.frame());
    },
    render() {
      engine.onFrame(screen.frame());
    },
    texts() {
      return engine.overlay()?.cells.map((cell) => `${cell.col}:${cell.text}`) ?? [];
    },
  };
}

/** 打一个字并按当前锚点（应用光标或真实光标）回显，让当前 epoch 进入已确认状态 */
function confirm(t: ReturnType<typeof setup>, char: string): void {
  t.type(char);
  const app = t.screen.flags.appCursor;
  if (app) {
    t.screen.cells.set(app.col, char);
    t.screen.flags.appCursor = { row: app.row, col: app.col + 1 };
  } else {
    t.screen.write(char);
  }
  t.render();
}

describe('anchoredFrame', () => {
  const base = new Screen();

  test('备用屏、鼠标上报在 TUI 预测开启时不再禁用，关闭时沿用旧规则', () => {
    for (const flags of [{ altScreen: true }, { mouseReporting: true }]) {
      base.flags = flags;
      expect(anchoredFrame(base.frame(), true)).not.toBeNull();
      expect(anchoredFrame(base.frame(), false)).toBeNull();
    }
  });

  test('密码输入、帧末仍在同步输出、视口不在底部时总是禁用', () => {
    const cases: Flags[] = [
      { passwordInput: true },
      { synchronizedOutput: true },
      { viewportAtBottom: false },
    ];
    for (const flags of cases) {
      base.flags = flags;
      expect(anchoredFrame(base.frame(), true)).toBeNull();
      expect(anchoredFrame(base.frame(), false)).toBeNull();
    }
  });

  test('隐藏光标：有应用自绘光标时改锚到它，找不到或开关关闭时禁用', () => {
    base.flags = { visible: false, appCursor: { row: 1, col: 7 } };
    expect(anchoredFrame(base.frame(), true)?.cursor).toEqual({
      row: 1,
      col: 7,
      visible: true,
      passwordInput: false,
    });
    expect(anchoredFrame(base.frame(), false)).toBeNull();
    base.flags = { visible: false };
    expect(anchoredFrame(base.frame(), true)).toBeNull();
  });
});

describe('TUI 内预测', () => {
  test('Claude Code 式输入框：隐藏光标 + 备用屏 + 鼠标上报，首字确认后按应用光标预测', () => {
    const t = setup({ altScreen: true, mouseReporting: true, visible: false });
    t.screen.write('> ');
    t.screen.cursor = { row: 3, col: 0 };
    t.screen.flags.appCursor = { row: 0, col: 2 };
    t.type('h');
    expect(t.engine.overlay()).toBeNull();
    t.screen.cells.set(2, 'h');
    t.screen.flags.appCursor = { row: 0, col: 3 };
    t.render();
    t.type('i');
    expect(t.texts()).toEqual(['3:i']);
    expect(t.engine.overlay()?.cursor).toEqual({ row: 0, col: 4 });
    t.screen.cells.set(3, 'i');
    t.screen.flags.appCursor = { row: 0, col: 4 };
    t.render();
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.recentMismatches).toBe(0);
  });

  test('应用光标消失（重绘中 / 多个候选）时清空预测且不计误判', () => {
    const t = setup({ altScreen: true, visible: false, appCursor: { row: 0, col: 0 } });
    confirm(t, 'a');
    t.type('b');
    expect(t.texts()).toEqual(['1:b']);
    t.screen.flags.appCursor = null;
    t.render();
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.recentMismatches).toBe(0);
  });

  test('P1-2：关闭 TUI 预测立即清掉备用屏里已显示的预测（不等下一帧、不计误判），之后不再预测', () => {
    const t = setup({ altScreen: true });
    confirm(t, 'a');
    t.type('b');
    expect(t.texts()).toEqual(['1:b']);
    const version = t.engine.version;
    t.engine.setPredictInTui(false);
    expect(t.engine.version).not.toBe(version);
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.nextDeadline()).toBeNull();
    t.type('c');
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.nextDeadline()).toBeNull();
    expect(t.engine.recentMismatches).toBe(0);
  });

  test('关闭 TUI 预测时普通 shell 画面里的预测保留', () => {
    const t = setup();
    confirm(t, 'a');
    t.type('b');
    t.engine.setPredictInTui(false);
    expect(t.texts()).toEqual(['1:b']);
  });

  test('P1-2：vim / less / copy-mode 导航键（服务器不回显）从不画出，不覆盖正文', () => {
    const t = setup({ altScreen: true });
    t.screen.write('hello world');
    for (const col of [0, 1, 2]) {
      t.screen.cursor.col = col;
      t.render();
      t.type('l');
      expect(t.engine.overlay()).toBeNull();
    }
    t.screen.cursor.col = 3;
    t.render();
    t.type('d');
    expect(t.engine.overlay()).toBeNull();
    t.advance(PREDICTION_MIN_EXPIRY_MS + 1);
    t.engine.tick();
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.nextDeadline()).toBeNull();
    expect(t.engine.recentMismatches).toBe(0);
  });

  test('vim insert 模式里 Esc 结束 epoch，之后的 normal 键回到暂定', () => {
    const t = setup({ altScreen: true });
    confirm(t, 'a');
    t.type('\x1b');
    t.type('h');
    expect(t.engine.overlay()).toBeNull();
  });

  test('TUI 内不回显或回显 * 的密码框：从不画出明文', () => {
    const t = setup({ altScreen: true, visible: false, appCursor: { row: 0, col: 10 } });
    t.screen.write('API key: ');
    for (const [i, char] of Array.from('sk-123').entries()) {
      t.type(char);
      expect(t.engine.overlay()).toBeNull();
      t.screen.cells.set(10 + i, '*');
      t.screen.flags.appCursor = { row: 0, col: 11 + i };
      t.render();
      expect(t.engine.overlay()).toBeNull();
    }
  });
});
