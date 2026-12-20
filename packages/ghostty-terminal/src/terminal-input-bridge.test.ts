// 滚轮余量的复位契约：resetPointerAccumulation（清除选择时调用）必须把纵向与横向
// 两条像素累加器一起清零，否则残留的半格余量会让下一次滚动提前跨格。
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { type GhosttyBindings, getGhosttyBindings } from './ghostty-wasm';
import { MOUSE_TRACKING_MODES } from './terminal-constants';
import {
  type InputBridgeHost,
  type TerminalHandles,
  TerminalInputBridge,
} from './terminal-input-bridge';
import { TerminalOutputSink } from './terminal-output-sink';
import { GHOSTTY_MOUSE_BUTTON_LEFT } from './terminal-pointer';
import type { GhosttyViewportGesture } from './types';

type MouseEncodeOptions = Parameters<GhosttyBindings['encodeMouseEvent']>[2];

const CELL_WIDTH = 9;
const CELL_HEIGHT = 16;
const MOUSE_REPORTING_MODES = new Set([1000, 1006]);

type FakeTimer = { at: number; callback: () => void };

// 合并窗口用假时钟驱动：真实 setTimeout 会让「5ms 后第二次手势」这类断言变成竞态。
function createClock() {
  const timers = new Map<number, FakeTimer>();
  let now = 1000;
  let nextId = 1;

  return {
    get pending(): number {
      return timers.size;
    },
    timing: {
      windowMs: 16,
      now: () => now,
      setTimer: (callback: () => void, delayMs: number): unknown => {
        const id = nextId++;
        timers.set(id, { at: now + delayMs, callback });
        return id;
      },
      clearTimer: (handle: unknown): void => {
        timers.delete(handle as number);
      },
    },
    advance(ms: number): void {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) {
          break;
        }
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
  };
}

type Harness = {
  bridge: TerminalInputBridge;
  mouseCalls: MouseEncodeOptions[];
  scrolled: number[];
  emitted: string[];
  modeQueries: number[];
  clock: ReturnType<typeof createClock>;
  flushes: { count: number };
  setMode(mode: number, enabled: boolean): void;
};

function createHarness(
  modes: ReadonlySet<number> = MOUSE_REPORTING_MODES,
  scrollResult?: boolean,
  hostOverrides?: {
    alternateMouse?: () => boolean;
    canScrollLines?: (direction: number) => boolean;
    isInputDisabled?: () => boolean;
    cellDimensions?: () => { width: number; height: number };
    screenBounds?: () => { left: number; top: number; width: number; height: number } | null;
    viewportCols?: () => number;
    viewportRows?: () => number;
  }
): Harness {
  const mouseCalls: MouseEncodeOptions[] = [];
  const scrolled: number[] = [];
  const emitted: string[] = [];
  const modeQueries: number[] = [];
  const activeModes = new Set(modes);
  const clock = createClock();
  const flushes = { count: 0 };

  const bindings = {
    isTerminalModeEnabled: (_terminal: number, mode: number) => {
      modeQueries.push(mode);
      return activeModes.has(mode);
    },
    setTerminalMode: (_terminal: number, mode: number, enabled: boolean) => {
      if (enabled) {
        activeModes.add(mode);
      } else {
        activeModes.delete(mode);
      }
    },
    resetMouseEncoder: () => {},
    encodeMouseEvent: (_encoder: number, _terminal: number, options: MouseEncodeOptions) => {
      mouseCalls.push(options);
      // 编码器只认 options.modes（桥接层的按代缓存），不再自己问 WASM
      return options.modes?.(1000) === false ? null : `mouse:${options.button ?? 'none'}`;
    },
    encodeKeyEvent: () => 'key',
    encodePaste: () => 'paste',
  } as unknown as GhosttyBindings;

  const handles: TerminalHandles = { terminal: 1, keyEncoder: 2, mouseEncoder: 3 };
  const host: InputBridgeHost = {
    cellDimensions:
      hostOverrides?.cellDimensions ?? (() => ({ width: CELL_WIDTH, height: CELL_HEIGHT })),
    screenBounds:
      hostOverrides?.screenBounds ?? (() => ({ left: 0, top: 0, width: 960, height: 480 })),
    isInputDisabled: hostOverrides?.isInputDisabled ?? (() => false),
    emitData: (data: string) => {
      emitted.push(data);
    },
    viewportCols: hostOverrides?.viewportCols ?? (() => 80),
    viewportRows: hostOverrides?.viewportRows ?? (() => 24),
    scrollLines: (amount: number) => {
      scrolled.push(amount);
      return scrollResult;
    },
    alternateMouse: hostOverrides?.alternateMouse,
    canScrollLines: hostOverrides?.canScrollLines,
    flushPendingOutput: () => {
      flushes.count += 1;
    },
  };

  return {
    bridge: new TerminalInputBridge(bindings, handles, host, clock.timing),
    mouseCalls,
    scrolled,
    emitted,
    modeQueries,
    clock,
    flushes,
    setMode: (mode: number, enabled: boolean) => {
      if (enabled) {
        activeModes.add(mode);
      } else {
        activeModes.delete(mode);
      }
    },
  };
}

function wheel(
  deltaX: number,
  deltaY: number,
  overrides: Partial<GhosttyViewportGesture> = {}
): GhosttyViewportGesture {
  return {
    source: 'wheel',
    deltaX,
    deltaY,
    deltaMode: 0,
    clientX: 40,
    clientY: 30,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    ...overrides,
  };
}

describe('TerminalInputBridge.resetPointerAccumulation', () => {
  test('横向滚动余量在复位后从零开始（partial horizontal scroll → clearSelection/reset → new scroll starts from zero）', () => {
    const { bridge, mouseCalls } = createHarness();

    // 5px < 9px cell：只累积不产出
    bridge.handleViewportGesture(wheel(5, 0));
    expect(mouseCalls.length).toBe(0);

    bridge.resetPointerAccumulation();

    // 复位后再来 5px 仍不足一格；若余量残留会凑成 10px → 误报一次按钮 7
    bridge.handleViewportGesture(wheel(5, 0));
    expect(mouseCalls.length).toBe(0);

    // 复位只清余量，不影响正常的整格换算
    bridge.handleViewportGesture(wheel(4, 0));
    expect(mouseCalls.map((call) => call.button)).toEqual([7]);
  });

  test('未复位时横向余量正常跨事件累积', () => {
    const { bridge, mouseCalls } = createHarness();

    bridge.handleViewportGesture(wheel(5, 0));
    bridge.handleViewportGesture(wheel(5, 0));

    expect(mouseCalls.map((call) => call.button)).toEqual([7]);
  });

  test('纵向余量同样在复位后清零', () => {
    const { bridge, scrolled } = createHarness(new Set());

    bridge.handleViewportGesture(wheel(0, 10));
    expect(scrolled).toEqual([]);

    bridge.resetPointerAccumulation();

    bridge.handleViewportGesture(wheel(0, 10));
    expect(scrolled).toEqual([]);

    bridge.handleViewportGesture(wheel(0, 6));
    expect(scrolled).toEqual([1]);
  });

  test('复位不丢已上报的按下按钮：其 release 仍要补发给应用', () => {
    const { bridge } = createHarness();

    bridge.mouse.pressedButtons.add(1);
    bridge.resetPointerAccumulation();

    expect([...bridge.mouse.pressedButtons]).toEqual([1]);
  });
});

describe('TerminalInputBridge.handleViewportGesture local scroll result', () => {
  test('returns the host boundary result instead of consuming a clamped scroll', () => {
    const { bridge, scrolled } = createHarness(new Set(), false);

    expect(bridge.handleViewportGesture(wheel(0, CELL_HEIGHT))).toBeFalse();
    expect(scrolled).toEqual([1]);
  });

  test('keeps the legacy consumed fallback when the host returns void', () => {
    const { bridge, scrolled } = createHarness(new Set());

    expect(bridge.handleViewportGesture(wheel(0, CELL_HEIGHT))).toBeTrue();
    expect(scrolled).toEqual([1]);
  });
});

function touch(deltaY: number): GhosttyViewportGesture {
  return {
    source: 'touch',
    deltaX: 0,
    deltaY,
    deltaMode: 0,
    clientX: 40,
    clientY: 30,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
  };
}

describe('TerminalInputBridge 滚轮上报的合并窗口', () => {
  test('一次滚轮通知的 N 行合成一条 emitData', () => {
    const { bridge, mouseCalls, emitted } = createHarness();

    expect(bridge.handleViewportGesture(wheel(0, CELL_HEIGHT * 5))).toBeTrue();

    expect(mouseCalls.length).toBe(5);
    expect(emitted).toEqual(['mouse:5'.repeat(5)]);
  });

  test('5ms 后的第二次手势落进尾随窗口，窗口关闭时一次发出', () => {
    const { bridge, emitted, clock } = createHarness();

    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT * 2));
    expect(emitted).toEqual(['mouse:5mouse:5']);

    clock.advance(5);
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    expect(emitted.length).toBe(1);

    clock.advance(16);
    expect(emitted).toEqual(['mouse:5mouse:5', 'mouse:5mouse:5']);
    expect(clock.pending).toBe(0);
  });

  test('触摸惯性帧走同一条合并窗口', () => {
    const { bridge, emitted, clock } = createHarness();

    bridge.handleViewportGesture(touch(CELL_HEIGHT));
    clock.advance(4);
    bridge.handleViewportGesture(touch(CELL_HEIGHT));
    clock.advance(4);
    bridge.handleViewportGesture(touch(CELL_HEIGHT));

    expect(emitted).toEqual(['mouse:5']);
    clock.advance(16);
    expect(emitted).toEqual(['mouse:5', 'mouse:5mouse:5']);
  });

  test('窗口挂起时的其他鼠标输入先把批次发出去再发自己', () => {
    const { bridge, emitted, clock } = createHarness();

    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    clock.advance(2);
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));

    expect(
      bridge.emitMouseInput({
        action: 'press',
        button: GHOSTTY_MOUSE_BUTTON_LEFT,
        clientX: 40,
        clientY: 30,
        mods: 0,
        anyButtonPressed: true,
      })
    ).toBeTrue();

    expect(emitted).toEqual(['mouse:5', 'mouse:5', 'mouse:1']);
    expect(clock.pending).toBe(0);
  });

  test('上报模式在窗口内被关掉：挂起字节直接丢弃', () => {
    const { bridge, emitted, clock, setMode } = createHarness();

    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    clock.advance(2);
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    expect(emitted.length).toBe(1);

    // 应用写入 ESC[?1000l 后控制器会 invalidateModeCache
    setMode(1000, false);
    bridge.invalidateModeCache();

    clock.advance(50);
    expect(emitted).toEqual(['mouse:5']);
    expect(clock.pending).toBe(0);
  });

  test('discardMouseReports（销毁 / 禁用输入）丢弃挂起字节且不留定时器', () => {
    const { bridge, emitted, clock } = createHarness();

    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    clock.advance(2);
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    bridge.discardMouseReports();

    clock.advance(50);
    expect(emitted).toEqual(['mouse:5']);
    expect(clock.pending).toBe(0);
  });

  test('alt 屏无鼠标上报时（即使应用开了 1007）滚轮被消费但不发任何输入、不滚本地视口', () => {
    const alt = createHarness(new Set([1007, 1049]));
    expect(alt.bridge.handleViewportGesture(wheel(0, CELL_HEIGHT * 3))).toBeTrue();
    expect(alt.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT))).toBeTrue();
    expect(
      alt.bridge.handleViewportGesture({
        source: 'touch',
        deltaY: CELL_HEIGHT * 2,
        clientX: 40,
        clientY: 30,
      })
    ).toBeFalse();
    expect(alt.emitted).toEqual([]);
    expect(alt.scrolled).toEqual([]);
    expect(alt.mouseCalls).toEqual([]);
  });

  test('主屏上即使应用开了 1007，滚轮仍滚本地 scrollback 且不发任何输入', () => {
    const primary = createHarness(new Set([1007]));
    expect(primary.bridge.handleViewportGesture(wheel(0, CELL_HEIGHT * 2))).toBeTrue();
    expect(primary.scrolled).toEqual([2]);
    expect(primary.emitted).toEqual([]);
  });

  test('alt 屏 + 鼠标上报 + 1007 时滚轮仍编码成鼠标滚轮报告', () => {
    const { bridge, emitted, scrolled, clock } = createHarness(new Set([1000, 1006, 1007, 1049]));
    expect(bridge.handleViewportGesture(wheel(0, CELL_HEIGHT))).toBeTrue();
    clock.advance(50);
    expect(emitted).toEqual(['mouse:5']);
    expect(scrolled).toEqual([]);
  });

  test('六行滚轮只做一轮模式查询', () => {
    const { bridge, mouseCalls, modeQueries } = createHarness();

    bridge.invalidateModeCache();
    modeQueries.length = 0;
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT * 6));

    expect(mouseCalls.length).toBe(6);
    // 同一代缓存内每个模式至多问一次 WASM
    expect(modeQueries.length).toBe(new Set(modeQueries).size);
    expect(modeQueries.length).toBeLessThanOrEqual(10);
  });
});

// 真实内核：写入走 TerminalOutputSink 的同一条路径（writeVt → 作废缓存 → 按 VT 流纠正跟踪协议）。
// 期望值按 xterm 语义：DECSET 任一跟踪模式即切换到它，DECRST 任一跟踪模式即整体关闭。
describe('TerminalInputBridge 鼠标跟踪互斥（xterm 语义）', () => {
  let bindings: GhosttyBindings;
  const disposers: Array<() => void> = [];

  beforeAll(async () => {
    bindings = await getGhosttyBindings();
  });

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
  });

  function createKernel() {
    const handles: TerminalHandles = {
      terminal: bindings.createTerminal(80, 24, 100),
      keyEncoder: bindings.createKeyEncoder(),
      mouseEncoder: bindings.createMouseEncoder(),
    };
    disposers.push(() => {
      bindings.freeMouseEncoder(handles.mouseEncoder);
      bindings.freeKeyEncoder(handles.keyEncoder);
      bindings.freeTerminal(handles.terminal);
    });
    const bridge = new TerminalInputBridge(bindings, handles, {
      cellDimensions: () => ({ width: CELL_WIDTH, height: CELL_HEIGHT }),
      screenBounds: () => ({ left: 0, top: 0, width: 960, height: 480 }),
      isInputDisabled: () => false,
      emitData: () => {},
      viewportCols: () => 80,
      viewportRows: () => 24,
      scrollLines: () => true,
      flushPendingOutput: () => {},
    });
    const sink = new TerminalOutputSink({
      writeVt: (data) => bindings.writeVt(handles.terminal, data),
      input: bridge,
      render: { noteOutput: () => {}, schedule: () => {} },
    });
    disposers.push(() => sink.dispose());
    const tracking = () => MOUSE_TRACKING_MODES.filter((mode) => bridge.isModeEnabled(mode));
    const kernelTracking = () =>
      MOUSE_TRACKING_MODES.filter((mode) => bindings.isTerminalModeEnabled(handles.terminal, mode));
    return { bridge, sink, tracking, kernelTracking };
  }

  test('1000h 之后 1003h：新模式取代旧模式，内核只留 1003', () => {
    const { sink, tracking, kernelTracking } = createKernel();

    sink.write('\x1b[?1000h\x1b[?1006h');
    expect(tracking()).toEqual([1000]);
    sink.write('\x1b[?1003h');

    expect(tracking()).toEqual([1003]);
    expect(kernelTracking()).toEqual([1003]);
  });

  test('1003h 之后 1000h：降级到 1000，悬停不再上报', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1003h');
    sink.write('\x1b[?1000h');

    expect(tracking()).toEqual([1000]);
    expect(bridge.routingState().mouseReporting).toBe(true);
  });

  test('同一段里置位多个跟踪模式：最后置位者生效', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?9h\x1b[?1002h\x1b[?1000;1003h');
    expect(tracking()).toEqual([1003]);

    sink.write('\x1b[?1003hx\x1b[?1002h');
    expect(tracking()).toEqual([1002]);
  });

  test('同一段里先开后关：整体关闭，不残留先开的模式', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1000h\x1b[?1002h\x1b[?1002l');

    expect(tracking()).toEqual([]);
    expect(bridge.routingState().mouseReporting).toBe(false);
  });

  test('关闭当前跟踪模式即整体关闭，1006 保留', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1000h\x1b[?1003h\x1b[?1006h');
    sink.write('\x1b[?1003l');

    expect(tracking()).toEqual([]);
    expect(bridge.routingState().mouseReporting).toBe(false);
    expect(bridge.isModeEnabled(1006)).toBe(true);
  });

  test('关闭 + 开启同段到达：新开启的模式生效', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?1003h');
    sink.write('\x1b[?1003l\x1b[?1002h');

    expect(tracking()).toEqual([1002]);
  });

  test('对非当前模式的 DECRST 同样关闭跟踪（1003h → 1000l）', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1003h');
    sink.write('\x1b[?1000l');

    expect(tracking()).toEqual([]);
    expect(bridge.routingState().mouseReporting).toBe(false);
  });

  test('跨 write 拆开的序列照样生效', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?10');
    expect(tracking()).toEqual([]);
    sink.write('03h');
    expect(tracking()).toEqual([1003]);

    sink.write('\x1b[?100');
    expect(tracking()).toEqual([1003]);
    sink.write('3l');
    expect(tracking()).toEqual([]);
  });

  test('RIS 清空跟踪后可重新开启', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?1003h');
    sink.write('\x1bc');
    expect(tracking()).toEqual([]);

    sink.write('\x1b[?1000h');
    expect(tracking()).toEqual([1000]);
  });

  test('1006l 只改编码，跟踪保持', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1003h\x1b[?1006h');
    sink.write('\x1b[?1006l');

    expect(tracking()).toEqual([1003]);
    expect(bridge.isModeEnabled(1006)).toBe(false);
  });

  test('退出 alt-screen 清掉跟踪模式，之后可重新开启', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1049h\x1b[?1003h\x1b[?1006h');
    expect(bridge.isAltScreenActive()).toBe(true);
    sink.write('\x1b[?1049l');

    expect(tracking()).toEqual([]);
    sink.write('\x1b[?1002h');
    expect(tracking()).toEqual([1002]);
  });

  test('进入 + 退出备用屏合并在一段里写入：跟踪模式不泄漏到主屏', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1049h\x1b[?1003h\x1b[?1006hTUI\x1b[?1049l');

    expect(bridge.isAltScreenActive()).toBe(false);
    expect(tracking()).toEqual([]);
  });

  test('隐藏期间完整经历一次 TUI：恢复可见时合并解析，跟踪模式不泄漏', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.setSuspended(true);
    sink.write('\x1b[?1049h');
    sink.write('\x1b[?1003h');
    sink.write('\x1b[?1049l$ ');
    sink.setSuspended(false);

    expect(bridge.isAltScreenActive()).toBe(false);
    expect(tracking()).toEqual([]);
  });

  test('退出备用屏后同段又开启跟踪：保留新开启的模式', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?1049h\x1b[?1003h');
    sink.write('\x1b[?1049l\x1b[?1000h');

    expect(tracking()).toEqual([1000]);
  });

  test('退出后又进入备用屏（同段）：仍在备用屏，跟踪保持', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?1049h\x1b[?1003h');
    sink.write('\x1b[?1049l\x1b[?1049h');

    expect(tracking()).toEqual([1003]);
  });

  test('主屏上冗余的退出备用屏（防御性 rmcup）不关主屏程序开的跟踪', () => {
    const { bridge, sink, tracking } = createKernel();

    sink.write('\x1b[?1003h\x1b[?1006h');
    sink.write('\x1b[?1049l');
    expect(bridge.isAltScreenActive()).toBe(false);
    expect(tracking()).toEqual([1003]);

    sink.write('\x1b[?1000h$ \x1b[?47l\x1b[?1047l');
    expect(tracking()).toEqual([1000]);
  });

  test('快照恢复进备用屏后，按内核校准：之后退出备用屏照常清掉跟踪', () => {
    const { bridge, sink, tracking } = createKernel();

    bridge.restoreModeSnapshot({
      ...bridge.exportModeSnapshot(),
      altScreen1049: true,
      mouseAny: true,
    });
    expect(bridge.isAltScreenActive()).toBe(true);
    expect(tracking()).toEqual([1003]);

    sink.write('\x1b[?1049l');
    expect(tracking()).toEqual([]);
  });

  test('ESC / CSI 中途的 C0 与 DEL 不打断序列（与内核一致）', () => {
    const { sink, tracking, kernelTracking } = createKernel();

    sink.write('\x1b[?1000h');
    sink.write('\x1b\x00[?1003h');
    expect(tracking()).toEqual([1003]);

    sink.write('\x1b[\x7f?1002h');
    expect(tracking()).toEqual([1002]);

    sink.write('\x1b[\x07?1002l');
    expect(tracking()).toEqual([]);
    expect(kernelTracking()).toEqual([]);
  });

  test('参数超过 24 个的 CSI 与内核一样整条忽略', () => {
    const { sink, tracking, kernelTracking } = createKernel();

    sink.write('\x1b[?1000h');
    sink.write(`\x1b[?${'1;'.repeat(24)}1003l`);
    expect(kernelTracking()).toEqual([1000]);
    expect(tracking()).toEqual([1000]);

    sink.write(`\x1b[?${'1;'.repeat(23)}1003h`);
    expect(tracking()).toEqual([1003]);
  });

  test('OSC / DCS / APC 字符串：内容字节不算模式变更，串内 ESC 与内核一样开始新序列', () => {
    const { sink, tracking, kernelTracking } = createKernel();

    sink.write('\x1b[?1000h');
    sink.write('\x1b]0;[?1000l\x07\x1bP[?1000l\x1b\\\x1b_[?1000l\x1b\\');
    expect(kernelTracking()).toEqual([1000]);
    expect(tracking()).toEqual([1000]);

    // tmux 透传把内层 ESC 加倍：第二个 ESC 结束 DCS 并开始真正的 CSI，内核照样执行
    sink.write('\x1bPtmux;\x1b\x1b[?1003h\x1b\\');
    expect(tracking()).toEqual([1003]);
  });

  test('字符集指定等 ESC 中间字节序列不被误认成 RIS', () => {
    const { sink, tracking } = createKernel();

    sink.write('\x1b[?1003h');
    sink.write('\x1b(c');

    expect(tracking()).toEqual([1003]);
  });

  test('快照恢复的多个跟踪位归一到能力最强者，之后的写入照常纠正', () => {
    const { bridge, sink, tracking } = createKernel();

    bridge.restoreModeSnapshot({
      ...bridge.exportModeSnapshot(),
      mouseNormal: true,
      mouseButton: true,
    });
    expect(tracking()).toEqual([1002]);

    sink.write('\x1b[?1002l');
    expect(tracking()).toEqual([]);
  });
});

describe('TerminalInputBridge 鼠标跟踪纠正（假内核）', () => {
  test('跟踪关闭时丢弃挂起的滚轮字节', () => {
    const { bridge, emitted, clock, setMode } = createHarness(new Set([1000, 1006]));
    bridge.reconcileTrackingModes();
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    clock.advance(2);
    bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));

    setMode(1000, false);
    bridge.invalidateModeCache();
    bridge.reconcileTrackingModes();

    clock.advance(50);
    expect(emitted).toEqual(['mouse:5']);
    expect(bridge.routingState().mouseReporting).toBe(false);
  });

  test('读写内核状态的入口先解析挂起的输出', () => {
    const { bridge, flushes } = createHarness();
    const steps: Array<[string, () => void]> = [
      ['isModeEnabled', () => bridge.isModeEnabled(1000)],
      ['encodePaste', () => bridge.encodePaste('x')],
      ['encodeSyntheticKey', () => bridge.encodeSyntheticKey('KeyA')],
      [
        'emitMouseInput',
        () =>
          bridge.emitMouseInput({
            action: 'press',
            button: GHOSTTY_MOUSE_BUTTON_LEFT,
            clientX: 40,
            clientY: 30,
            mods: 0,
            anyButtonPressed: true,
          }),
      ],
      ['restoreModeSnapshot', () => bridge.restoreModeSnapshot(bridge.exportModeSnapshot())],
      ['clearMouseTrackingModes', () => bridge.clearMouseTrackingModes()],
    ];

    for (const [name, step] of steps) {
      const before = flushes.count;
      step();
      expect({ name, flushed: flushes.count > before }).toEqual({ name, flushed: true });
    }
  });

  test('clearMouseTrackingModes 之后悬停链路无上报，1006 保留', () => {
    const { bridge } = createHarness(new Set([1003, 1006]));

    bridge.clearMouseTrackingModes();

    expect(bridge.routingState().mouseReporting).toBe(false);
    expect(bridge.isModeEnabled(1006)).toBe(true);
  });

  test('clearMouseTrackingModes 作废已上报按键与链接手势，不动本地选区', () => {
    const { bridge } = createHarness(new Set([1000, 1006]));
    const hit = { kind: 'url' as const, url: 'https://example.com', explicit: true };
    bridge.mouse.primary = 'swallowed';
    bridge.mouse.pendingLink = { line: 0, col: 0, hit };
    bridge.mouse.pendingAlternateClick = { line: 1, col: 2 };
    bridge.mouse.pressedButtons.add(2);

    bridge.clearMouseTrackingModes();

    expect(bridge.mouse.primary as string).toBe('none');
    expect(bridge.mouse.pendingLink).toBeNull();
    expect(bridge.mouse.pendingAlternateClick).toBeNull();
    expect(bridge.mouse.pressedButtons.size).toBe(0);

    bridge.mouse.primary = 'selection';
    bridge.mouse.pendingAlternateClick = { line: 1, col: 2 };
    bridge.clearMouseTrackingModes();
    expect(bridge.mouse.primary).toBe('selection');
    expect(bridge.mouse.pendingAlternateClick).toBeNull();
  });
});

describe('Mac 触控板滚动与防误输入', () => {
  test('上报模式下斜向纵滑只报纵向按钮 4/5，不把微弱 deltaX 漏成按钮 6/7', () => {
    const { bridge, mouseCalls, clock } = createHarness();

    for (let index = 0; index < 4; index += 1) {
      expect(bridge.handleViewportGesture(wheel(3, CELL_HEIGHT))).toBeTrue();
    }
    expect(bridge.handleViewportGesture(wheel(-3, -CELL_HEIGHT))).toBeTrue();
    clock.advance(50);

    expect(mouseCalls.map((call) => call.button)).toEqual([5, 5, 5, 5, 4]);
  });

  test('上报模式下斜向横滑只报横向按钮 6/7，不把微弱 deltaY 漏成按钮 4/5', () => {
    const { bridge, mouseCalls, clock } = createHarness();

    for (let index = 0; index < 5; index += 1) {
      expect(bridge.handleViewportGesture(wheel(CELL_WIDTH, 4))).toBeTrue();
    }
    clock.advance(50);

    expect(mouseCalls.map((call) => call.button)).toEqual([7, 7, 7, 7, 7]);
  });

  test('上报模式下亚格像素事件返回 true 防止双滚，禁用输入时返回 false 且不累积余量', () => {
    const enabled = createHarness();
    expect(enabled.bridge.handleViewportGesture(wheel(0, 6))).toBeTrue();
    expect(enabled.bridge.handleViewportGesture(wheel(0, 6))).toBeTrue();
    expect(enabled.mouseCalls.length).toBe(0);
    expect(enabled.bridge.handleViewportGesture(wheel(0, 6))).toBeTrue();
    expect(enabled.mouseCalls.map((call) => call.button)).toEqual([5]);

    let disabled = true;
    const readonly = createHarness(MOUSE_REPORTING_MODES, undefined, {
      isInputDisabled: () => disabled,
    });
    expect(readonly.bridge.handleViewportGesture(wheel(0, 10))).toBeFalse();
    expect(readonly.mouseCalls.length).toBe(0);

    disabled = false;
    expect(readonly.bridge.handleViewportGesture(wheel(0, 10))).toBeTrue();
    expect(readonly.mouseCalls.length).toBe(0);
    expect(readonly.bridge.handleViewportGesture(wheel(0, 6))).toBeTrue();
    expect(readonly.mouseCalls.map((call) => call.button)).toEqual([5]);
  });

  test('普通 scrollback 亚格像素事件按是否可滚返回消费态，避免双滚并保留边界交还', () => {
    let canScroll = true;
    const { bridge, scrolled } = createHarness(new Set(), true, {
      canScrollLines: () => canScroll,
    });

    expect(bridge.handleViewportGesture(wheel(0, 6))).toBeTrue();
    expect(scrolled).toEqual([]);

    canScroll = false;
    expect(bridge.handleViewportGesture(wheel(0, 6))).toBeFalse();
    expect(scrolled).toEqual([]);
  });

  test('非上报模式下 Ctrl+滚轮（触控板缩放）交还浏览器；上报模式下仍按原生修饰键上报', () => {
    const primary = createHarness(new Set(), true, { canScrollLines: () => true });
    expect(
      primary.bridge.handleViewportGesture({ ...wheel(0, -CELL_HEIGHT), ctrlKey: true })
    ).toBeFalse();
    expect(primary.scrolled).toEqual([]);
    expect(primary.emitted).toEqual([]);

    const alt = createHarness(new Set([1049, 1007]));
    expect(
      alt.bridge.handleViewportGesture({ ...wheel(0, -CELL_HEIGHT), ctrlKey: true })
    ).toBeFalse();
    expect(alt.emitted).toEqual([]);

    const reporting = createHarness();
    expect(
      reporting.bridge.handleViewportGesture({ ...wheel(0, -CELL_HEIGHT), ctrlKey: true })
    ).toBeTrue();
    expect(reporting.mouseCalls.length).toBe(1);
    expect(reporting.mouseCalls[0]?.mods).toBeGreaterThan(0);
  });

  test('鼠标上报模式切换时清零残留亚格余量，不跨模式触发误滚或误上报', () => {
    const { bridge, scrolled, mouseCalls, setMode } = createHarness(new Set());

    // 主屏攒下 10px（未满 16px）
    bridge.handleViewportGesture(wheel(0, 10));
    expect(scrolled).toEqual([]);

    // 进入 TUI 开启鼠标上报：旧余量必须清零，再来 6px 不得凑整触发误报
    setMode(1000, true);
    setMode(1006, true);
    bridge.invalidateModeCache();
    expect(bridge.handleViewportGesture(wheel(0, 6))).toBeTrue();
    expect(mouseCalls.length).toBe(0);

    // 退出 TUI 回到主屏：上报期攒下的 6px 同样清零，再来 10px 不得误滚 scrollback
    setMode(1000, false);
    bridge.invalidateModeCache();
    bridge.handleViewportGesture(wheel(0, 10));
    expect(scrolled).toEqual([]);
  });

  test('alt 屏无鼠标上报时斜向纵滑（含 1007）仍静默吞掉、不发输入也不滚本地视口', () => {
    const alt = createHarness(new Set([1007, 1049]));

    expect(alt.bridge.handleViewportGesture(wheel(3, -CELL_HEIGHT * 2))).toBeTrue();
    expect(alt.bridge.handleViewportGesture(wheel(-2, 6))).toBeTrue();
    expect(alt.emitted).toEqual([]);
    expect(alt.scrolled).toEqual([]);
    expect(alt.mouseCalls).toEqual([]);
  });
});

test('备用屏只向明确支持滚轮的前台应用发送纵向 SGR，切换程序后停止', () => {
  let enabled = true;
  const h = createHarness(new Set([1049]), undefined, { alternateMouse: () => enabled });
  for (let i = 0; i < 4; i++) {
    h.bridge.handleViewportGesture(wheel(1, -4));
    h.bridge.handleViewportGesture(wheel(1, 0));
  }
  enabled = false;
  h.bridge.handleViewportGesture(wheel(0, 32));
  h.clock.advance(50);
  expect(h.emitted).toEqual(['\x1b[<64;5;2M']);
  expect(h.scrolled).toEqual([]);
});

describe('备用屏滚轮坐标（alternateMouse）', () => {
  for (const source of ['wheel', 'touch'] as const) {
    test(`不同位置重复上下滚轮与多行上报均携带真实 1-based 坐标并受视口行数上限约束（${source}）`, () => {
      const h = createHarness(new Set([1049]), undefined, { alternateMouse: () => true });

      expect(
        h.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT, { source, clientX: 90, clientY: 80 }))
      ).toBeTrue();
      h.clock.advance(20);
      expect(
        h.bridge.handleViewportGesture(
          wheel(0, -CELL_HEIGHT * 3, { source, clientX: 275, clientY: 195 })
        )
      ).toBeTrue();
      h.clock.advance(20);
      expect(
        h.bridge.handleViewportGesture(
          wheel(0, CELL_HEIGHT, { source, clientX: 450, clientY: 320 })
        )
      ).toBeTrue();
      h.clock.advance(20);
      expect(
        h.bridge.handleViewportGesture(
          wheel(0, CELL_HEIGHT * 40, { source, clientX: 90, clientY: 80 })
        )
      ).toBeTrue();

      expect(h.emitted).toEqual([
        '\x1b[<64;11;6M',
        '\x1b[<64;31;13M'.repeat(3),
        '\x1b[<65;51;21M',
        '\x1b[<65;11;6M'.repeat(24),
      ]);
      expect(h.scrolled).toEqual([]);
      expect(h.mouseCalls).toEqual([]);
    });
  }

  test('按屏幕偏移、小数 cell 尺寸、视口夹取与亚格累积生成与备用屏单击一致的坐标', () => {
    const h = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      screenBounds: () => ({ left: 100, top: 50, width: 690, height: 375 }),
      cellDimensions: () => ({ width: 8.5, height: 15.5 }),
      viewportCols: () => 80,
      viewportRows: () => 24,
    });

    expect(
      h.bridge.handleViewportGesture(wheel(0, -15.5, { clientX: 100, clientY: 50 }))
    ).toBeTrue();
    h.clock.advance(20);
    expect(h.bridge.handleViewportGesture(wheel(0, -8, { clientX: 699, clientY: 88 }))).toBeTrue();
    expect(h.emitted).toEqual(['\x1b[<64;1;1M']);
    expect(h.bridge.handleViewportGesture(wheel(0, -8, { clientX: 699, clientY: 88 }))).toBeTrue();
    h.clock.advance(20);
    expect(h.bridge.handleViewportGesture(wheel(0, 32, { clientX: 788, clientY: 424 }))).toBeTrue();

    expect(h.emitted).toEqual([
      '\x1b[<64;1;1M',
      '\x1b[<64;71;3M',
      '\x1b[<65;80;24M\x1b[<65;80;24M',
    ]);
  });

  test('越界、缺失布局、非法 cell、禁用输入、主屏与原生跟踪均受守卫保护', () => {
    const bounds = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      screenBounds: () => ({ left: 100, top: 50, width: 690, height: 375 }),
      cellDimensions: () => ({ width: 8.5, height: 15.5 }),
    });
    expect(
      bounds.bridge.handleViewportGesture(wheel(0, -10, { clientX: 200, clientY: 100 }))
    ).toBeTrue();
    for (const point of [
      { clientX: 99, clientY: 50 },
      { clientX: 790, clientY: 50 },
      { clientX: 100, clientY: 49 },
      { clientX: 100, clientY: 425 },
    ]) {
      expect(bounds.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT, point))).toBeTrue();
      expect(
        bounds.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT, { source: 'touch', ...point }))
      ).toBeFalse();
    }
    expect(
      bounds.bridge.handleViewportGesture(wheel(0, -10, { clientX: 200, clientY: 100 }))
    ).toBeTrue();
    bounds.clock.advance(50);
    expect(bounds.emitted).toEqual([]);

    const noBounds = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      screenBounds: () => null,
    });
    expect(noBounds.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT))).toBeTrue();
    expect(noBounds.bridge.handleViewportGesture(touch(-CELL_HEIGHT))).toBeFalse();
    expect(noBounds.emitted).toEqual([]);

    const badCell = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      cellDimensions: () => ({ width: 0, height: CELL_HEIGHT }),
    });
    expect(badCell.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT))).toBeTrue();
    expect(badCell.bridge.handleViewportGesture(touch(-CELL_HEIGHT))).toBeFalse();
    expect(badCell.emitted).toEqual([]);

    const disabled = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      isInputDisabled: () => true,
    });
    expect(disabled.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT))).toBeTrue();
    expect(disabled.bridge.handleViewportGesture(touch(-CELL_HEIGHT))).toBeFalse();
    expect(disabled.emitted).toEqual([]);

    const shell = createHarness(new Set(), undefined, { alternateMouse: () => true });
    expect(shell.bridge.handleViewportGesture(wheel(0, CELL_HEIGHT))).toBeTrue();
    expect(shell.scrolled).toEqual([1]);
    expect(shell.emitted).toEqual([]);

    const native = createHarness(new Set([1049, 1000, 1006]), undefined, {
      alternateMouse: () => true,
    });
    expect(native.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT))).toBeTrue();
    expect(native.mouseCalls.length).toBe(1);
    expect(native.emitted).toEqual(['mouse:4']);
  });
});

describe('备用屏左键单击（alternateMouse）', () => {
  test('按屏幕偏移、小数 cell 尺寸与视口尺寸换算精确 1-based SGR 按下与抬起', () => {
    const h = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      screenBounds: () => ({ left: 100, top: 50, width: 690, height: 375 }),
      cellDimensions: () => ({ width: 8.5, height: 15.5 }),
      viewportCols: () => 80,
      viewportRows: () => 24,
    });

    expect(h.bridge.isAlternateMouseClickEnabled()).toBeTrue();
    expect(h.bridge.emitAlternateMouseClick({ clientX: 100, clientY: 50 })).toBeTrue();
    expect(h.bridge.emitAlternateMouseClick({ clientX: 699, clientY: 88 })).toBeTrue();
    expect(h.bridge.emitAlternateMouseClick({ clientX: 788, clientY: 424 })).toBeTrue();
    expect(h.bridge.emitAlternateMouseClick({ clientX: 99, clientY: 50 })).toBeFalse();
    expect(h.bridge.emitAlternateMouseClick({ clientX: 790, clientY: 50 })).toBeFalse();

    expect(h.emitted).toEqual([
      '\x1b[<0;1;1M\x1b[<0;1;1m',
      '\x1b[<0;71;3M\x1b[<0;71;3m',
      '\x1b[<0;80;24M\x1b[<0;80;24m',
    ]);
  });

  test('先冲刷合并窗口里挂起的滚轮上报，再发送左键单击', () => {
    const h = createHarness(new Set([1049]), undefined, { alternateMouse: () => true });

    h.bridge.handleViewportGesture(wheel(0, -CELL_HEIGHT));
    h.clock.advance(4);
    h.bridge.handleViewportGesture(wheel(0, CELL_HEIGHT));
    expect(h.emitted).toEqual(['\x1b[<64;5;2M']);

    expect(h.bridge.emitAlternateMouseClick({ clientX: 18, clientY: 32 })).toBeTrue();
    expect(h.emitted).toEqual(['\x1b[<64;5;2M', '\x1b[<65;5;2M', '\x1b[<0;3;3M\x1b[<0;3;3m']);
  });

  test('主屏、原生上报、禁用 stdin 与切换程序后都不发备用屏单击', () => {
    const mainScreen = createHarness(new Set(), undefined, { alternateMouse: () => true });
    expect(mainScreen.bridge.isAlternateMouseClickEnabled()).toBeFalse();
    expect(mainScreen.bridge.emitAlternateMouseClick({ clientX: 10, clientY: 10 })).toBeFalse();
    expect(mainScreen.emitted).toEqual([]);

    const nativeReporting = createHarness(new Set([1049, 1000, 1006]), undefined, {
      alternateMouse: () => true,
    });
    expect(nativeReporting.bridge.isAlternateMouseClickEnabled()).toBeFalse();
    expect(
      nativeReporting.bridge.emitAlternateMouseClick({ clientX: 10, clientY: 10 })
    ).toBeFalse();
    expect(nativeReporting.emitted).toEqual([]);

    const disabled = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => true,
      isInputDisabled: () => true,
    });
    expect(disabled.bridge.isAlternateMouseClickEnabled()).toBeFalse();
    expect(disabled.bridge.emitAlternateMouseClick({ clientX: 10, clientY: 10 })).toBeFalse();
    expect(disabled.emitted).toEqual([]);

    let codexActive = true;
    const switched = createHarness(new Set([1049]), undefined, {
      alternateMouse: () => codexActive,
    });
    expect(switched.bridge.isAlternateMouseClickEnabled()).toBeTrue();
    codexActive = false;
    expect(switched.bridge.isAlternateMouseClickEnabled()).toBeFalse();
    expect(switched.bridge.emitAlternateMouseClick({ clientX: 10, clientY: 10 })).toBeFalse();
    expect(switched.emitted).toEqual([]);
  });

  test('resetPointerGesture 清空 pendingAlternateClick', () => {
    const h = createHarness(new Set([1049]), undefined, { alternateMouse: () => true });
    h.bridge.mouse.pendingAlternateClick = { line: 2, col: 4 };

    h.bridge.resetPointerGesture();

    expect(h.bridge.mouse.pendingAlternateClick).toBeNull();
  });
});
