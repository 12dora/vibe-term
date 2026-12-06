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
  test('Claude Code 式输入框：隐藏光标 + 备用屏 + 鼠标上报，按应用光标预测并确认', () => {
    const t = setup({ altScreen: true, mouseReporting: true, visible: false });
    t.screen.write('> ');
    t.screen.cursor = { row: 3, col: 0 };
    t.screen.flags.appCursor = { row: 0, col: 2 };
    t.type('h');
    t.type('i');
    expect(t.texts()).toEqual(['2:h', '3:i']);
    expect(t.engine.overlay()?.cursor).toEqual({ row: 0, col: 4 });
    t.screen.cells.set(2, 'h');
    t.screen.flags.appCursor = { row: 0, col: 3 };
    t.render();
    expect(t.texts()).toEqual(['3:i']);
    t.screen.cells.set(3, 'i');
    t.screen.flags.appCursor = { row: 0, col: 4 };
    t.render();
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.recentMismatches).toBe(0);
  });

  test('应用光标消失（重绘中 / 多个候选）时清空预测且不计误判', () => {
    const t = setup({ altScreen: true, visible: false, appCursor: { row: 0, col: 0 } });
    t.type('a');
    expect(t.texts()).toEqual(['0:a']);
    t.screen.flags.appCursor = null;
    t.render();
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.recentMismatches).toBe(0);
  });

  test('关闭 TUI 预测：下一帧清掉备用屏里已显示的预测，之后不再预测', () => {
    const t = setup({ altScreen: true });
    t.type('a');
    expect(t.texts()).toEqual(['0:a']);
    t.engine.setPredictInTui(false);
    t.render();
    expect(t.engine.overlay()).toBeNull();
    t.type('b');
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.nextDeadline()).toBeNull();
  });
});

describe('epoch 首字', () => {
  test('回显到了但回车尚未处理（光标仍在打断点）：首字暂定，不画在旧行', () => {
    const t = setup();
    t.type('ls');
    t.type('\r');
    t.screen.write('ls');
    t.render();
    t.type('x');
    expect(t.texts()).toEqual([]);
  });

  test('回车与回显同帧到达：光标换行后首字立即显示', () => {
    const t = setup();
    t.type('ls');
    t.type('\r');
    t.screen.write('ls');
    t.screen.cursor = { row: 1, col: 0 };
    t.render();
    t.type('x');
    expect(t.engine.overlay()?.cells).toEqual([
      { row: 1, col: 0, text: 'x', wide: false, underline: true },
    ]);
  });

  test('连续两次打断都未被处理：无法判定落点，首字回到暂定', () => {
    const t = setup();
    t.type('\r');
    t.type('\x1b[A');
    t.screen.cursor = { row: 0, col: 5 };
    t.render();
    t.type('x');
    expect(t.engine.overlay()).toBeNull();
    t.screen.write('x');
    t.render();
    t.type('y');
    expect(t.texts()).toEqual(['6:y']);
  });

  test('窗口内有误判时首字回到暂定', () => {
    const t = setup();
    t.type('a');
    t.advance(PREDICTION_MIN_EXPIRY_MS + 1);
    t.engine.tick();
    expect(t.engine.recentMismatches).toBe(1);
    t.type('b');
    expect(t.engine.overlay()).toBeNull();
  });

  test('非回显输入的可见首字过期计一次误判，由退避机制收敛', () => {
    const t = setup();
    t.type('j');
    expect(t.texts()).toEqual(['0:j']);
    t.advance(PREDICTION_MIN_EXPIRY_MS + 1);
    t.engine.tick();
    expect(t.engine.overlay()).toBeNull();
    expect(t.engine.recentMismatches).toBe(1);
  });
});
