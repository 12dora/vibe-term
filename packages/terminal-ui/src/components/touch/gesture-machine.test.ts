import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';
import { MobileTouchGestureMachine } from './gesture-machine';
import { LONG_PRESS_SELECT_MS } from './touch-geometry';
import type { TerminalScroller } from './types';

// bun 没有 DOM 全局：scroll-bypass 里的 `instanceof Element/HTMLElement` 需要可解析的构造器。
interface FakeRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

class FakeElement {
  constructor(
    private readonly selectors: string[] = [],
    private readonly children: Record<string, FakeElement> = {},
    private readonly rect: FakeRect = { left: 0, right: 0, top: 0, bottom: 0 }
  ) {}

  closest(selector: string): FakeElement | null {
    return this.selectors.includes(selector) ? this : null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.children[selector] ?? null;
  }

  getBoundingClientRect(): FakeRect {
    return this.rect;
  }
}

// 右缘 36px 热区的容器：.xterm 占 0..200 × 0..400，x ≥ 164 落在热区内。
function hotzoneContainer(): FakeElement {
  return new FakeElement([], {
    '.xterm': new FakeElement([], {}, { left: 0, right: 200, top: 0, bottom: 400 }),
  });
}

const domGlobals = globalThis as unknown as { Element?: unknown; HTMLElement?: unknown };
let savedElement: unknown;
let savedHtmlElement: unknown;

beforeAll(() => {
  savedElement = domGlobals.Element;
  savedHtmlElement = domGlobals.HTMLElement;
  domGlobals.Element = FakeElement;
  domGlobals.HTMLElement = FakeElement;
});

afterAll(() => {
  domGlobals.Element = savedElement;
  domGlobals.HTMLElement = savedHtmlElement;
});

afterEach(() => {
  jest.useRealTimers();
});

const CELL_HEIGHT = 20;

interface FakeTouch {
  identifier: number;
  clientX: number;
  clientY: number;
}

function touch(identifier: number, clientX: number, clientY: number): FakeTouch {
  return { identifier, clientX, clientY };
}

function touchEvent(
  touches: FakeTouch[],
  changedTouches: FakeTouch[] = touches,
  target: unknown = null
) {
  const event = {
    touches: { length: touches.length, item: (i: number) => touches[i] ?? null },
    changedTouches: {
      length: changedTouches.length,
      item: (i: number) => changedTouches[i] ?? null,
    },
    target,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  return event;
}

function asTouchEvent(event: ReturnType<typeof touchEvent>): TouchEvent {
  return event as unknown as TouchEvent;
}

interface PanState {
  scrollLeft: number;
  scrollTop: number;
  overflowX: number;
  overflowY: number;
}

interface Harness {
  machine: MobileTouchGestureMachine;
  calls: string[];
  setReporting: (reporting: boolean) => void;
  /** 把终端置为「已滚回历史」（viewportY 落后 baseY） */
  setScrolledBack: () => void;
  pan: PanState | null;
}

function createHarness(options: {
  reporting: boolean;
  alternateMouseScroll?: boolean;
  pressSucceeds?: boolean;
  /** 省略 = 未开启平移视口（Terminal 的 viewportPan 为 false），终端不暴露 panMetrics/panBy */
  pan?: Partial<PanState>;
  container?: FakeElement;
  /** 最近一帧的光标视口行号；省略 = 读不到光标（轻点永远不聚焦） */
  cursorRow?: number;
  onSelectionCommitted?: () => void;
  readOnly?: boolean;
  inputDisabled?: boolean;
  /** 省略 = 终端不暴露 openLinkAt；否则表示触点是否落在链接上 */
  linkAtPoint?: boolean;
  /** 终端行高；省略 = CELL_HEIGHT */
  cellHeight?: number;
}): Harness {
  const calls: string[] = [];
  let reporting = options.reporting;
  const alternateMouseScroll = options.alternateMouseScroll ?? false;
  const pressSucceeds = options.pressSucceeds ?? true;
  const pan: PanState | null = options.pan
    ? { scrollLeft: 0, scrollTop: 0, overflowX: 0, overflowY: 0, ...options.pan }
    : null;

  const terminal: TerminalScroller = {
    scrollLines: (amount) => {
      calls.push(`scrollLines(${amount})`);
    },
    handleViewportGesture: (gesture) => {
      calls.push(`viewportGesture(${gesture.deltaY},${gesture.clientX},${gesture.clientY})`);
      return true;
    },
    isMouseReporting: () => reporting,
    isAlternateMouseScrollEnabled: () => alternateMouseScroll,
    sendTouchMouseEvent: ({ action, clientX, clientY }) => {
      if (action === 'press' && !pressSucceeds) {
        calls.push(`press-rejected(${clientX},${clientY})`);
        return false;
      }
      calls.push(`${action}(${clientX},${clientY})`);
      return true;
    },
    startTouchSelection: (clientX, clientY, mode) => {
      calls.push(`startSelection(${clientX},${clientY},${mode})`);
      return true;
    },
    updateTouchSelection: (clientX, clientY) =>
      calls.push(`updateSelection(${clientX},${clientY})`),
    endTouchSelection: () => calls.push('endSelection'),
    noteTouchHandled: () => calls.push('noteTouchHandled'),
    focus: () => calls.push('focus'),
    isInputDisabled: options.inputDisabled ? () => true : undefined,
  };
  if (options.linkAtPoint !== undefined) {
    const onLink = options.linkAtPoint;
    terminal.openLinkAt = (clientX, clientY, trigger) => {
      calls.push(`openLinkAt(${clientX},${clientY},${trigger})`);
      return onLink;
    };
  }
  if (options.cursorRow !== undefined) {
    terminal.lastCursor = { visible: true, y: options.cursorRow };
    terminal.buffer = { active: { viewportY: 10, baseY: 10 } };
  }
  terminal._core = {
    _renderService: {
      dimensions: { css: { cell: { height: options.cellHeight ?? CELL_HEIGHT } } },
    },
  };

  if (pan) {
    terminal.panMetrics = () => ({ ...pan });
    terminal.panBy = (deltaX, deltaY) => {
      const nextLeft = Math.max(0, Math.min(pan.overflowX, pan.scrollLeft + deltaX));
      const nextTop = Math.max(0, Math.min(pan.overflowY, pan.scrollTop + deltaY));
      const applied = { deltaX: nextLeft - pan.scrollLeft, deltaY: nextTop - pan.scrollTop };
      pan.scrollLeft = nextLeft;
      pan.scrollTop = nextTop;
      calls.push(`panBy(${applied.deltaX},${applied.deltaY})`);
      return applied;
    };
  }

  const machine = new MobileTouchGestureMachine({
    container: (options.container ?? new FakeElement()) as unknown as Element,
    resolveTerminal: () => terminal,
    elementFromPoint: () => null,
    onSelectionCommitted: options.onSelectionCommitted,
    readOnly: options.readOnly,
  });

  return {
    machine,
    calls,
    pan,
    setReporting: (next) => {
      reporting = next;
    },
    setScrolledBack: () => {
      terminal.buffer = { active: { viewportY: 2, baseY: 10 } };
    },
  };
}

describe('mouse reporting gestures', () => {
  test('tap emits press+release at the start point with no motion', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    const end = touchEvent([], [touch(1, 103, 101)]);
    machine.handleTouchEnd(asTouchEvent(end));

    // 光标行读不到时轻点不碰焦点（这里的桩终端没有 lastCursor）
    expect(calls).toEqual(['press(100,100)', 'release(100,100)', 'noteTouchHandled']);
    expect(end.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('idle');
  });

  test('a within-tolerance move stays a tap', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 108, 106)])));

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('pending');
  });

  test('a rejected press swallows the tap without emitting a release', () => {
    const { machine, calls } = createHarness({ reporting: true, pressSucceeds: false });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 100)])));

    expect(calls).toEqual(['press-rejected(100,100)', 'noteTouchHandled']);
    expect(machine.currentState()).toBe('idle');
  });

  test('single-finger movement scrolls via wheel reports instead of dragging', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    expect(machine.currentState()).toBe('pending');

    const move = touchEvent([touch(1, 100, 160)]);
    machine.handleTouchMove(asTouchEvent(move));

    expect(calls).toEqual(['viewportGesture(40,100,160)']);
    expect(calls.some((call) => call.startsWith('press'))).toBe(false);
    expect(calls.some((call) => call.startsWith('motion'))).toBe(false);
    expect(move.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('scroll');
  });

  test('lifting after a single-finger scroll emits no tap report', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));
    calls.length = 0;
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 160)])));

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('idle');
  });

  test('a non-primary finger lifting keeps the scroll alive', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));
    calls.length = 0;
    machine.handleTouchEnd(asTouchEvent(touchEvent([touch(1, 100, 160)], [touch(2, 300, 300)])));

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('scroll');
  });

  test('touchcancel during a single-finger scroll leaves no pressed button', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));
    calls.length = 0;
    machine.handleTouchCancel(asTouchEvent(touchEvent([], [touch(1, 100, 160)])));

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('idle');
  });
});

describe('tap on a link', () => {
  const surface = () => new FakeElement(['.xterm']);
  const screenContainer = () =>
    new FakeElement([], {
      '.xterm-screen': new FakeElement([], {}, { left: 0, right: 200, top: 0, bottom: 400 }),
    });

  test('上报模式点中链接：打开链接，不上报鼠标、不聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: true,
      linkAtPoint: true,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)])));
    const end = touchEvent([], [touch(1, 103, 111)]);
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual(['openLinkAt(100,110,tap)', 'noteTouchHandled']);
    expect(end.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('idle');
  });

  test('上报模式没点中链接：照常上报，点光标行照常聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: true,
      linkAtPoint: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)])));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)])));

    expect(calls).toEqual([
      'openLinkAt(100,110,tap)',
      'press(100,110)',
      'release(100,110)',
      'noteTouchHandled',
      'focus',
    ]);
  });

  test('非上报模式点中链接：打开链接，不聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: true,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    const end = touchEvent([], [touch(1, 101, 111)], surface());
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual(['openLinkAt(100,110,tap)', 'noteTouchHandled']);
    expect(end.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('idle');
  });

  test('非上报模式没点中链接：行为不变（点光标行聚焦）', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));

    expect(calls).toEqual(['openLinkAt(100,110,tap)', 'noteTouchHandled', 'focus']);
  });

  test('越过位移容差的手势永不调用 openLinkAt', () => {
    for (const reporting of [true, false]) {
      const { machine, calls } = createHarness({ reporting, linkAtPoint: true });
      machine.handleTouchStart(
        asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, surface()))
      );
      machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)], undefined, surface())));
      machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 160)], surface())));

      expect(calls.some((call) => call.startsWith('openLinkAt'))).toBe(false);
    }
  });

  test('非上报模式双指捏合（首指不动、次指移动）不算轻点：不打开链接、不聚焦、不起长按选择', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: true,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchStart(
      asTouchEvent(touchEvent([touch(1, 100, 110), touch(2, 140, 110)], undefined, surface()))
    );
    machine.handleTouchMove(
      asTouchEvent(touchEvent([touch(1, 100, 110), touch(2, 170, 110)], undefined, surface()))
    );
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    machine.handleTouchEnd(
      asTouchEvent(touchEvent([touch(1, 100, 110)], [touch(2, 170, 110)], surface()))
    );
    const end = touchEvent([], [touch(1, 100, 110)], surface());
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual([]);
    expect(end.defaultPrevented).toBe(false);
    expect(machine.currentState()).toBe('idle');
  });

  test('下一次单指轻点不受上一次多指手势残留影响', () => {
    const { machine, calls } = createHarness({ reporting: false, linkAtPoint: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchStart(
      asTouchEvent(touchEvent([touch(1, 100, 110), touch(2, 140, 110)], undefined, surface()))
    );
    machine.handleTouchEnd(
      asTouchEvent(touchEvent([touch(1, 100, 110)], [touch(2, 140, 110)], surface()))
    );
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));
    calls.length = 0;

    machine.handleTouchStart(asTouchEvent(touchEvent([touch(3, 60, 60)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(3, 60, 60)], surface())));

    expect(calls).toEqual(['openLinkAt(60,60,tap)', 'noteTouchHandled']);
  });

  test('小行高下容差内的位移已真实滚动：不算轻点，不打开链接，长按也解除', () => {
    jest.useFakeTimers();
    // 12px × 1.3 = 15.6px ≥ 行高 14 → 滚出一行，但位移未超过 12px 容差
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: true,
      cellHeight: 14,
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, surface())));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 188)], undefined, surface())));
    expect(calls.some((call) => call.startsWith('viewportGesture'))).toBe(true);
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    calls.length = 0;
    const end = touchEvent([], [touch(1, 100, 188)], surface());
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual([]);
    expect(end.defaultPrevented).toBe(false);
  });

  test('容差内的平移（轴锁 8px）同样不算轻点', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: true,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, surface())));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 90, 200)], undefined, surface())));
    expect(machine.currentState()).toBe('pan');
    calls.length = 0;
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 90, 200)], surface())));

    expect(calls).toEqual([]);
  });

  test('覆盖层上的轻点（非终端画布）不尝试打开链接', () => {
    const { machine, calls } = createHarness({ reporting: false, linkAtPoint: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, {})));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], {})));

    expect(calls).toEqual([]);
  });

  test('热区 bypass 态的轻点不打开链接', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: true,
      container: hotzoneContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 180, 100)], undefined, surface())));
    expect(machine.currentState()).toBe('bypass');
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 180, 100)], surface())));

    expect(calls.some((call) => call.startsWith('openLinkAt'))).toBe(false);
  });

  test('长按选区不受影响：不尝试打开链接', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: false, linkAtPoint: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 200)])));

    expect(calls).toEqual(['startSelection(100,200,word)', 'endSelection', 'noteTouchHandled']);
  });

  test('只读终端（readOnly）点中链接照常打开', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      linkAtPoint: true,
      readOnly: true,
      inputDisabled: true,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));

    expect(calls).toEqual(['openLinkAt(100,110,tap)', 'noteTouchHandled']);
  });

  test('终端未暴露 openLinkAt 时行为与之前完全一致', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 100)])));

    expect(calls).toEqual(['press(100,100)', 'release(100,100)', 'noteTouchHandled']);
  });
});

describe('two-finger wheel', () => {
  test('a second finger before any press turns the gesture into wheel reports', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100), touch(2, 160, 100)])));
    expect(machine.currentState()).toBe('wheel');

    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 60), touch(2, 160, 60)])));

    // 质心位移 40px * 1.3 = 52px → 2 整行 = 40px，余 12px 留在累积器
    expect(calls).toEqual(['viewportGesture(40,100,60)']);
    expect(calls.some((call) => call.startsWith('press'))).toBe(false);
    expect(calls.some((call) => call.startsWith('motion'))).toBe(false);
  });

  test('fingers lifting one at a time re-anchor the centroid without emitting', () => {
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100), touch(2, 160, 100)])));
    machine.handleTouchEnd(asTouchEvent(touchEvent([touch(1, 100, 100)], [touch(2, 160, 100)])));
    expect(machine.currentState()).toBe('wheel');
    expect(calls).toEqual([]);

    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 100)])));
    expect(machine.currentState()).toBe('idle');
  });
});

describe('non-reporting scroll', () => {
  test('single-finger movement feeds whole lines to the viewport gesture', () => {
    const { machine, calls } = createHarness({ reporting: false });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    expect(machine.currentState()).toBe('scroll');

    const move = touchEvent([touch(1, 100, 160)]);
    machine.handleTouchMove(asTouchEvent(move));

    expect(calls).toEqual(['viewportGesture(40,100,160)']);
    expect(move.defaultPrevented).toBe(true);
  });

  test('sub-line movement neither scrolls nor swallows the event', () => {
    const { machine, calls } = createHarness({ reporting: false });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));

    const move = touchEvent([touch(1, 100, 195)]);
    machine.handleTouchMove(asTouchEvent(move));

    expect(calls).toEqual([]);
    expect(move.defaultPrevented).toBe(false);
  });
});

// 触屏轻点画布：合成鼠标序列一律作废（它会隐式聚焦 helper textarea 弹键盘、或反过来
// 夺走焦点收键盘）；只有点在光标所在行才显式聚焦唤起软键盘。
describe('tap on the canvas only wakes the keyboard on the cursor row', () => {
  const surface = () => new FakeElement(['.xterm']);
  // .xterm-screen 顶在 y=0，CELL_HEIGHT=20 → 光标行 5 覆盖 client y ∈ [100, 120)
  const screenContainer = () =>
    new FakeElement([], {
      '.xterm-screen': new FakeElement([], {}, { left: 0, right: 200, top: 0, bottom: 400 }),
    });

  test('轻点画布：压掉合成鼠标序列，且不聚焦', () => {
    const { machine, calls } = createHarness({ reporting: false });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, surface())));
    const end = touchEvent([], [touch(1, 101, 201)], surface());
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual(['noteTouchHandled']);
    expect(end.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('idle');
  });

  test('滚动过的手势不算轻点，抬指不额外干预', () => {
    const { machine, calls } = createHarness({ reporting: false });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, surface())));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)], undefined, surface())));
    calls.length = 0;
    const end = touchEvent([], [touch(1, 100, 160)], surface());
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual([]);
    expect(end.defaultPrevented).toBe(false);
  });

  test('点在光标行上：聚焦（唤起软键盘）', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));

    expect(calls).toEqual(['noteTouchHandled', 'focus']);
  });

  test('点在光标行上下一行内：同样聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 85)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 85)], surface())));

    expect(calls).toEqual(['noteTouchHandled', 'focus']);
  });

  test('点在离光标很远的行：不聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 300)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 300)], surface())));

    expect(calls).toEqual(['noteTouchHandled']);
  });

  test('已滚回历史：光标行不在屏上，点哪都不聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    calls.length = 0;
    // 手势进行中滚回历史：viewportY 落后于 baseY
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));
    expect(calls).toEqual(['noteTouchHandled', 'focus']);

    const scrolledBack = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
    });
    scrolledBack.setScrolledBack();
    scrolledBack.machine.handleTouchStart(
      asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface()))
    );
    scrolledBack.machine.handleTouchEnd(
      asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface()))
    );
    expect(scrolledBack.calls).toEqual(['noteTouchHandled']);
  });

  test('上报模式点光标行同样唤起键盘，且照常发鼠标字节', () => {
    const { machine, calls } = createHarness({
      reporting: true,
      cursorRow: 5,
      container: screenContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));

    expect(calls).toEqual(['press(100,110)', 'release(100,110)', 'noteTouchHandled', 'focus']);
  });

  test('stdin 禁用时点光标行不聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
      inputDisabled: true,
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));

    expect(calls).toEqual(['noteTouchHandled']);
  });

  test('readOnly 选项同样不聚焦', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      cursorRow: 5,
      container: screenContainer(),
      readOnly: true,
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface())));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface())));

    expect(calls).toEqual(['noteTouchHandled']);
  });

  test('覆盖层（选区工具条）上的轻点放行，按钮仍可点', () => {
    const { machine, calls } = createHarness({ reporting: false });
    const toolbar = new FakeElement(['[data-testid="terminal-selection-toolbar"]']);
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, toolbar)));
    const end = touchEvent([], [touch(1, 100, 200)], toolbar);
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual([]);
    expect(end.defaultPrevented).toBe(false);
    expect(machine.currentState()).toBe('idle');
  });

  test('上报模式下点选区工具条不发鼠标、不清选区、不 preventDefault', () => {
    const { machine, calls } = createHarness({ reporting: true });
    const toolbar = new FakeElement(['[data-testid="terminal-selection-toolbar"]']);
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, toolbar)));
    const end = touchEvent([], [touch(1, 100, 200)], toolbar);
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual([]);
    expect(end.defaultPrevented).toBe(false);
    expect(machine.currentState()).toBe('idle');
  });
});

describe('long-press selection', () => {
  test('holding still starts a word selection and drives it with further moves', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    expect(machine.currentState()).toBe('select');

    const move = touchEvent([touch(1, 130, 100)]);
    machine.handleTouchMove(asTouchEvent(move));
    const end = touchEvent([], [touch(1, 130, 100)]);
    machine.handleTouchEnd(asTouchEvent(end));

    expect(calls).toEqual([
      'startSelection(100,100,word)',
      'updateSelection(130,100)',
      'endSelection',
      'noteTouchHandled',
    ]);
    expect(move.defaultPrevented).toBe(true);
    expect(end.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('idle');
  });

  test('select 抬指同步回调 onSelectionCommitted', () => {
    jest.useFakeTimers();
    const committed: string[] = [];
    const { machine } = createHarness({
      reporting: false,
      onSelectionCommitted: () => committed.push('committed'),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 100)])));
    expect(committed).toEqual(['committed']);
  });

  test('工具条上的长按不会起新选区', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: true });
    const toolbar = new FakeElement(['[data-testid="terminal-selection-toolbar"]']);
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)], undefined, toolbar)));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS * 2);
    expect(machine.currentState()).toBe('idle');
    expect(calls.some((call) => call.startsWith('startSelection'))).toBe(false);
    const end = touchEvent([], [touch(1, 100, 200)], toolbar);
    machine.handleTouchEnd(asTouchEvent(end));
    expect(end.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  });

  test('crossing the scroll threshold disarms the long press', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS * 2);

    expect(calls).toEqual(['viewportGesture(40,100,160)']);
    expect(calls.some((call) => call.startsWith('startSelection'))).toBe(false);
    expect(machine.currentState()).toBe('scroll');
  });

  test('a long press while mouse reporting still selects locally, reporting nothing', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 150)])));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 150)])));

    expect(calls).toEqual([
      'startSelection(100,200,word)',
      'updateSelection(100,150)',
      'endSelection',
      'noteTouchHandled',
    ]);
    expect(calls.some((call) => call.startsWith('viewportGesture'))).toBe(false);
    expect(machine.currentState()).toBe('idle');
  });

  test('a second finger disarms the long press', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100), touch(2, 160, 100)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS * 2);

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('wheel');
  });

  test('contextmenu is suppressed only while a selection is live', () => {
    jest.useFakeTimers();
    const { machine } = createHarness({ reporting: true });
    const before = touchEvent([]);
    machine.handleContextMenu(asTouchEvent(before));
    expect(before.defaultPrevented).toBe(false);

    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS);
    const during = touchEvent([]);
    machine.handleContextMenu(asTouchEvent(during));
    expect(during.defaultPrevented).toBe(true);
  });

  test('dispose disarms a pending long press', () => {
    jest.useFakeTimers();
    const { machine, calls } = createHarness({ reporting: true });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 100)])));
    machine.dispose();
    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS * 2);

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('pending');
  });

  test('handing the gesture back to the native scrollbar disarms the long press', () => {
    jest.useFakeTimers();
    const calls: string[] = [];
    const terminal: TerminalScroller = {
      scrollLines: () => {},
      isMouseReporting: () => false,
      startTouchSelection: (clientX, clientY, mode) => {
        calls.push(`startSelection(${clientX},${clientY},${mode})`);
        return true;
      },
    };
    let inScrollbar = false;
    const scrollbar = new FakeElement(['.scrollbar']);
    const machine = new MobileTouchGestureMachine({
      container: new FakeElement() as unknown as Element,
      resolveTerminal: () => terminal,
      elementFromPoint: () => (inScrollbar ? (scrollbar as unknown as Element) : null),
    });

    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    expect(machine.currentState()).toBe('scroll');

    inScrollbar = true;
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 104, 202)])));
    expect(machine.currentState()).toBe('bypass');

    jest.advanceTimersByTime(LONG_PRESS_SELECT_MS * 2);
    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('bypass');
  });
});

// follower 的平移视口：单指手势按轴锁分流，纵向到边后按嵌套滚动语义回落 scrollback。
describe('平移视口手势', () => {
  test('横向拖动平移 X，不触发 scrollback', () => {
    const { machine, calls, pan } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));

    const move = touchEvent([touch(1, 60, 200)]);
    machine.handleTouchMove(asTouchEvent(move));

    expect(calls).toEqual(['panBy(40,0)']);
    expect(pan?.scrollLeft).toBe(40);
    expect(move.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('pan');
  });

  test('轴锁定在 X 后纵向抖动不会漏进 scrollback', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 60, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 40, 160)])));

    expect(calls).toEqual(['panBy(40,0)', 'panBy(20,0)']);
    expect(calls.some((call) => call.startsWith('viewportGesture'))).toBe(false);
  });

  test('纵向拖动在还有余量时平移 Y', () => {
    const { machine, calls, pan } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));

    const move = touchEvent([touch(1, 100, 160)]);
    machine.handleTouchMove(asTouchEvent(move));

    expect(calls).toEqual(['panBy(0,40)']);
    expect(pan?.scrollTop).toBe(40);
    expect(move.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('pan');
  });

  test('纵向到边后整段位移回落 scrollback', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100, scrollTop: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));

    const move = touchEvent([touch(1, 100, 160)]);
    machine.handleTouchMove(asTouchEvent(move));

    expect(calls).toEqual(['viewportGesture(40,100,160)']);
    expect(move.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('scroll');
  });

  test('纵向跨越边界时先平移剩余量、余下的才喂 scrollback', () => {
    const { machine, calls, pan } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100, scrollTop: 90 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));

    // 位移 40px：10px 用完平移余量，剩 30px × 1.3 = 39px → 1 整行 scrollback
    expect(calls).toEqual(['panBy(0,10)', 'viewportGesture(20,100,160)']);
    expect(pan?.scrollTop).toBe(100);
    expect(machine.currentState()).toBe('pan');
  });

  test('该轴不超尺寸时手势语义与未开平移完全一致', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      pan: { overflowX: 0, overflowY: 0 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));

    const horizontal = touchEvent([touch(1, 60, 200)]);
    machine.handleTouchMove(asTouchEvent(horizontal));
    expect(calls).toEqual([]);
    expect(horizontal.defaultPrevented).toBe(false);

    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 60, 160)])));
    expect(calls).toEqual(['viewportGesture(40,60,160)']);
    expect(machine.currentState()).toBe('scroll');
  });

  test('未开启平移时终端不暴露 panBy，仍走原有 scrollback', () => {
    const { machine, calls } = createHarness({ reporting: false });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 60, 160)])));

    expect(calls).toEqual(['viewportGesture(40,60,160)']);
    expect(machine.currentState()).toBe('scroll');
  });

  test('上报模式下平移不介入，滚轮上报语义不变', () => {
    const { machine, calls, pan } = createHarness({
      reporting: true,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));

    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 60, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 60, 160)])));

    expect(calls.some((call) => call.startsWith('panBy'))).toBe(false);
    expect(calls).toEqual(['viewportGesture(40,60,160)']);
    expect(pan?.scrollLeft).toBe(0);
    expect(machine.currentState()).toBe('scroll');
  });

  test('轴锁阈值内的微小位移不定轴，也不平移', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 96, 197)])));

    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('scroll');
  });

  test('手势结束后轴锁复位，下一次手势可换轴', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 60, 200)])));
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 60, 200)])));
    expect(machine.currentState()).toBe('idle');

    calls.length = 0;
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));

    expect(calls).toEqual(['panBy(0,40)']);
  });

  // 平移视口上挂了 touch-action:none，右缘热区若还交还原生就是一条死带。
  test('平移生效时右缘热区起手仍然平移，不交还原生', () => {
    const { machine, calls, pan } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
      container: hotzoneContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 190, 200)])));
    expect(machine.currentState()).toBe('scroll');

    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 190, 160)])));

    expect(calls).toEqual(['panBy(0,40)']);
    expect(pan?.scrollTop).toBe(40);
    expect(machine.currentState()).toBe('pan');
  });

  test('未开启平移时右缘热区起手照旧交还原生', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      container: hotzoneContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 190, 200)])));
    expect(machine.currentState()).toBe('bypass');

    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 190, 160)])));
    expect(calls).toEqual([]);
    expect(machine.currentState()).toBe('bypass');
  });

  test('开了平移但两轴都不超尺寸时，右缘热区仍交还原生', () => {
    const { machine } = createHarness({
      reporting: false,
      pan: { overflowX: 0, overflowY: 0 },
      container: hotzoneContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 190, 200)])));

    expect(machine.currentState()).toBe('bypass');
  });

  test('平移生效时真正命中滚动条元素仍交还原生', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      pan: { overflowX: 200, overflowY: 100 },
      container: hotzoneContainer(),
    });
    const scrollbar = new FakeElement(['.scrollbar']);
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 190, 200)], undefined, scrollbar)));

    expect(machine.currentState()).toBe('bypass');
    expect(calls).toEqual([]);
  });
});

describe('备用屏滚轮回退（alternateMouseScroll）', () => {
  test('右缘 36px 热区允许滚动，但真正命中滚动条元素仍交还原生', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      alternateMouseScroll: true,
      container: hotzoneContainer(),
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 190, 200)])));
    expect(machine.currentState()).toBe('scroll');

    const move = touchEvent([touch(1, 190, 160)]);
    machine.handleTouchMove(asTouchEvent(move));
    expect(calls).toEqual(['viewportGesture(40,190,160)']);
    expect(move.defaultPrevented).toBe(true);
    expect(machine.currentState()).toBe('scroll');

    const scrollbar = new FakeElement(['.scrollbar']);
    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 190, 160)])));
    calls.length = 0;
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(2, 190, 200)], undefined, scrollbar)));
    expect(machine.currentState()).toBe('bypass');
    expect(calls).toEqual([]);
  });

  test('滚动中途加入第二指切入 wheel 重锚，首指抬起不跳滚且沿剩余手指坐标继续', () => {
    const { machine, calls } = createHarness({
      reporting: false,
      alternateMouseScroll: true,
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 200)])));
    machine.handleTouchMove(asTouchEvent(touchEvent([touch(1, 100, 160)])));
    expect(calls).toEqual(['viewportGesture(40,100,160)']);
    calls.length = 0;

    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 160), touch(2, 180, 320)])));
    expect(machine.currentState()).toBe('wheel');

    machine.handleTouchEnd(asTouchEvent(touchEvent([touch(2, 180, 320)], [touch(1, 100, 160)])));
    expect(machine.currentState()).toBe('wheel');
    expect(calls).toEqual([]);

    const move = touchEvent([touch(2, 180, 280)]);
    machine.handleTouchMove(asTouchEvent(move));
    expect(calls).toEqual(['viewportGesture(40,180,280)']);
    expect(move.defaultPrevented).toBe(true);

    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(2, 180, 280)])));
    expect(machine.currentState()).toBe('idle');
    expect(calls.some((call) => call.startsWith('press') || call.startsWith('release'))).toBe(
      false
    );
  });

  test('不进入 pending 态，轻点保持普通画布语义且不发原生鼠标点击', () => {
    const surface = new FakeElement(['.xterm']);
    const container = new FakeElement([], {
      '.xterm-screen': new FakeElement([], {}, { left: 0, right: 200, top: 0, bottom: 400 }),
    });
    const { machine, calls } = createHarness({
      reporting: false,
      alternateMouseScroll: true,
      cursorRow: 5,
      container,
    });
    machine.handleTouchStart(asTouchEvent(touchEvent([touch(1, 100, 110)], undefined, surface)));
    expect(machine.currentState()).toBe('scroll');

    machine.handleTouchEnd(asTouchEvent(touchEvent([], [touch(1, 100, 110)], surface)));
    expect(calls).toEqual(['noteTouchHandled', 'focus']);
    expect(machine.currentState()).toBe('idle');
  });
});
