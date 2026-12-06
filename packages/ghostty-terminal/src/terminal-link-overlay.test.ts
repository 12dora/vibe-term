import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  LINK_HOVER_WINDOW_MS,
  LINK_OVERLAY_MAX_DEFER_MS,
  LINK_QUIET_MS,
  TerminalLinkOverlay,
} from './terminal-link-overlay';
import type { LinkViewState, TerminalLinkResolver } from './terminal-link-resolver';
import type { LinkUnderlineSegment } from './terminal-links';
import type { GhosttyRenderRow } from './types';

let clock = 0;
let previousNow: () => number;
let timers: Array<() => void> = [];
let previousSetTimeout: typeof setTimeout;
let previousClearTimeout: typeof clearTimeout;

beforeEach(() => {
  clock = 10_000;
  previousNow = performance.now;
  performance.now = () => clock;
  timers = [];
  previousSetTimeout = globalThis.setTimeout;
  previousClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((callback: () => void) => {
    timers.push(callback);
    return timers.length as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = (() => {}) as unknown as typeof clearTimeout;
});

afterEach(() => {
  performance.now = previousNow;
  globalThis.setTimeout = previousSetTimeout;
  globalThis.clearTimeout = previousClearTimeout;
});

function runTimers(): void {
  const queue = timers;
  timers = [];
  for (const callback of queue) {
    callback();
  }
}

function row(y: number, dirty = false): GhosttyRenderRow {
  return { y, dirty, wrap: false, wrapContinuation: false, text: '', cells: [] };
}

function createHarness() {
  const calls = { warm: 0, segments: 0 };
  const drawn: LinkUnderlineSegment[][] = [];
  let cleared = 0;
  let lastOutputAt = 0;
  let segments: LinkUnderlineSegment[] = [{ row: 2, startCol: 0, endCol: 3 }];
  const view = { offset: 0 } as LinkViewState;
  const links = {
    warm: () => {
      calls.warm += 1;
    },
    segments: () => {
      calls.segments += 1;
      return segments;
    },
  } as unknown as TerminalLinkResolver;
  const overlay = new TerminalLinkOverlay(links, {
    target: () => ({
      drawLinkUnderlines: (next) => drawn.push(next),
      clearLinkUnderlines: () => {
        cleared += 1;
      },
    }),
    view: () => view,
    lastOutputAt: () => lastOutputAt,
  });
  return {
    overlay,
    calls,
    drawn,
    view,
    cleared: () => cleared,
    output: () => {
      lastOutputAt = clock;
    },
    setSegments: (next: LinkUnderlineSegment[]) => {
      segments = next;
    },
  };
}

describe('TerminalLinkOverlay 避开输出流', () => {
  test('无悬停时渲染后不预热 OSC 8；悬停窗口内每帧预热，窗口过后停止', () => {
    const harness = createHarness();
    harness.overlay.afterRows(harness.view);
    expect(harness.calls.warm).toBe(0);

    harness.overlay.noteHover();
    harness.overlay.afterRows(harness.view);
    expect(harness.calls.warm).toBe(1);

    clock += LINK_HOVER_WINDOW_MS;
    harness.overlay.afterRows(harness.view);
    expect(harness.calls.warm).toBe(1);
  });

  test('输出流动期间顺延检测，静默后才预热 + 计算下划线', () => {
    const harness = createHarness();
    harness.output();
    harness.overlay.afterRender(0, [row(0, true)]);
    runTimers();
    expect(harness.calls.segments).toBe(0);
    expect(timers).toHaveLength(1);

    clock += LINK_QUIET_MS;
    runTimers();
    expect(harness.calls.warm).toBe(1);
    expect(harness.calls.segments).toBe(1);
    expect(harness.drawn.at(-1)).toEqual([{ row: 2, startCol: 0, endCol: 3 }]);
  });

  test('持续不停的输出最多顺延 LINK_OVERLAY_MAX_DEFER_MS', () => {
    const harness = createHarness();
    harness.overlay.schedule();
    let elapsed = 0;
    while (harness.calls.segments === 0 && elapsed <= LINK_OVERLAY_MAX_DEFER_MS + 200) {
      harness.output();
      runTimers();
      clock += 50;
      elapsed += 50;
    }
    expect(harness.calls.segments).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(LINK_OVERLAY_MAX_DEFER_MS);
  });

  test('输出改写了带下划线的行或视口滚动时清掉下划线；无关行不动', () => {
    const harness = createHarness();
    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(1);

    harness.overlay.afterRender(0, [row(1, true), row(2, false)]);
    expect(harness.cleared()).toBe(0);

    harness.overlay.afterRender(0, [row(2, true)]);
    expect(harness.cleared()).toBe(1);

    harness.overlay.update(0);
    harness.overlay.afterRender(3, [row(0)]);
    expect(harness.cleared()).toBe(2);
  });

  test('cancel 复位顺延起点', () => {
    const harness = createHarness();
    harness.output();
    harness.overlay.schedule();
    runTimers();
    harness.overlay.cancel();
    clock += LINK_OVERLAY_MAX_DEFER_MS;
    harness.output();
    harness.overlay.schedule();
    runTimers();
    expect(harness.calls.segments).toBe(0);
  });
});
