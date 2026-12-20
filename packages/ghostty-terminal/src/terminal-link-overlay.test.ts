import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { EMPTY_SELECTION_LINE_MODEL } from './selection-model';
import {
  LINK_HOVER_WINDOW_MS,
  LINK_OVERLAY_MAX_DEFER_MS,
  LINK_QUIET_MS,
  TerminalLinkOverlay,
} from './terminal-link-overlay';
import type { LinkViewState, TerminalLinkResolver } from './terminal-link-resolver';
import type { LinkUnderlineSegment } from './terminal-links';
import type { GhosttyRenderCell, GhosttyRenderRow } from './types';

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

const STYLE = {} as GhosttyRenderCell['style'];
const LINK_TEXT = 'https://example.com/a';
const LINK_LINE = `● ${LINK_TEXT} (1s)`;
const LINK_SEGMENT = { row: 2, startCol: 2, endCol: 22 };

function row(y: number, dirty = false, text = ''): GhosttyRenderRow {
  const cells = Array.from(text, (char, x) => ({
    x,
    text: char,
    codepoints: [],
    widthKind: 'narrow' as const,
    hasText: true,
    hasHyperlink: false,
    style: STYLE,
    fgColor: null,
    bgColor: null,
  }));
  return { y, dirty, wrap: false, wrapContinuation: false, text, cells };
}

// 带链接的行在链接列上打 OSC 8 标记。
function explicitRows(rows: GhosttyRenderRow[]): GhosttyRenderRow[] {
  for (const item of rows) {
    if (item.text !== LINK_LINE) continue;
    item.cells = item.cells.map((cell) =>
      cell.x >= LINK_SEGMENT.startCol && cell.x <= LINK_SEGMENT.endCol
        ? { ...cell, hasHyperlink: true }
        : cell
    );
  }
  return rows;
}

// 4 行视口；默认第 2 行是带链接的行，dirty 列出的行标脏，lines 覆盖对应行的文字。
function screen(dirty: number[] = [], lines: Record<number, string> = {}): GhosttyRenderRow[] {
  return [0, 1, 2, 3].map((y) =>
    row(y, dirty.includes(y), lines[y] ?? (y === 2 ? LINK_LINE : `row ${y}`))
  );
}

function createHarness() {
  const calls = { warm: 0, segments: 0, renders: 0, uriReads: 0 };
  const uris = new Map<number, string>();
  let unresolved = false;
  const drawn: LinkUnderlineSegment[][] = [];
  let cleared = 0;
  let lastOutputAt = 0;
  let segments: LinkUnderlineSegment[] = [LINK_SEGMENT];
  let generation = 0;
  const rows = screen();
  const view: LinkViewState = {
    offset: 0,
    viewportRows: rows.length,
    synced: true,
    rows,
    getLineModel: () => EMPTY_SELECTION_LINE_MODEL,
    fileLinkContext: null,
  };
  const links = {
    warm: () => {
      calls.warm += 1;
    },
    segments: () => {
      calls.segments += 1;
      return segments;
    },
    hasUnresolved: () => unresolved,
    explicitUriAt: (_view: LinkViewState, line: number) => {
      calls.uriReads += 1;
      return uris.get(line) ?? null;
    },
  } as unknown as TerminalLinkResolver;
  const overlay = new TerminalLinkOverlay(links, {
    target: () => ({
      linkLayerGeneration: generation,
      drawLinkUnderlines: (next) => drawn.push(next),
      clearLinkUnderlines: () => {
        cleared += 1;
      },
    }),
    view: () => view,
    lastOutputAt: () => lastOutputAt,
    requestRender: () => {
      calls.renders += 1;
    },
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
    setUnresolved: (next: boolean) => {
      unresolved = next;
    },
    uris,
    wipeLayer: () => {
      generation += 1;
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
    harness.overlay.afterRender(0, screen([0]));
    runTimers();
    expect(harness.calls.segments).toBe(0);
    expect(timers).toHaveLength(1);

    clock += LINK_QUIET_MS;
    runTimers();
    expect(harness.calls.warm).toBe(1);
    expect(harness.calls.segments).toBe(1);
    expect(harness.drawn.at(-1)).toEqual([LINK_SEGMENT]);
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

  test('链接行段外的格子变化（行首 ● 闪烁、链接后的计时器）不碰画布', () => {
    const harness = createHarness();
    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(1);

    harness.overlay.afterRender(0, screen([1]));
    harness.overlay.afterRender(0, screen([2], { 2: `  ${LINK_TEXT} (1s)` }));
    harness.overlay.afterRender(0, screen([2], { 2: `● ${LINK_TEXT} (2s)` }));
    expect(harness.cleared()).toBe(0);
    expect(harness.drawn).toHaveLength(1);
  });

  test('链接自身文字变了只丢那一段：用剩下的段重画，不整层清空', () => {
    const harness = createHarness();
    const other = { row: 0, startCol: 0, endCol: 20 };
    harness.setSegments([other, LINK_SEGMENT]);
    harness.view.rows = screen([], { 0: LINK_TEXT });
    harness.overlay.update(0);

    harness.overlay.afterRender(0, screen([2], { 0: LINK_TEXT, 2: `● ${LINK_TEXT}b (1s)` }));
    expect(harness.cleared()).toBe(0);
    expect(harness.drawn.at(-1)).toEqual([other]);

    harness.overlay.afterRender(0, screen([0], { 0: 'gone' }));
    expect(harness.cleared()).toBe(1);
  });

  test('视口滚动按绝对行平移段，移出视口才丢', () => {
    const harness = createHarness();
    harness.overlay.update(0);

    harness.overlay.afterRender(1, screen([], { 1: LINK_LINE, 2: 'row 3' }));
    expect(harness.drawn.at(-1)).toEqual([{ ...LINK_SEGMENT, row: 1 }]);

    harness.overlay.afterRender(3, screen());
    expect(harness.cleared()).toBe(1);
  });

  test('重算结果与已画集合相同：不碰画布；位图被清空过则重画', () => {
    const harness = createHarness();
    harness.overlay.update(0);
    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(1);

    harness.wipeLayer();
    harness.overlay.afterRender(0, screen());
    expect(harness.drawn).toHaveLength(2);
    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(2);
  });

  test('reset 清层并忘掉已画段；repaint 只在有段时重画', () => {
    const harness = createHarness();
    harness.overlay.update(0);
    harness.overlay.repaint();
    expect(harness.drawn).toHaveLength(2);

    harness.output();
    harness.overlay.schedule();
    harness.overlay.reset();
    expect(harness.cleared()).toBe(1);
    expect((harness.overlay.task as unknown as { timer: unknown }).timer).toBeNull();

    harness.overlay.repaint();
    harness.overlay.afterRender(0, screen([2], { 2: 'changed' }));
    expect(harness.drawn).toHaveLength(2);
    expect(harness.cleared()).toBe(1);

    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(3);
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

  test('重算时内核不同步且有未读到 URI 的 OSC 8 行：借下一帧预热并当帧补画（无需悬停）', () => {
    const harness = createHarness();
    harness.view.synced = false;
    harness.setUnresolved(true);
    harness.overlay.update(0);
    expect(harness.calls.renders).toBe(1);
    const drawnBefore = harness.drawn.length;

    harness.view.synced = true;
    harness.overlay.afterRows(harness.view);
    expect(harness.calls.warm).toBe(2);
    harness.setUnresolved(false);
    harness.setSegments([LINK_SEGMENT, { row: 0, startCol: 0, endCol: 2 }]);
    harness.overlay.afterRender(0, screen());
    expect(harness.drawn).toHaveLength(drawnBefore + 1);
    expect(timers).toHaveLength(0);

    const warmed = harness.calls.warm;
    harness.overlay.afterRows(harness.view);
    expect(harness.calls.warm).toBe(warmed);
  });

  test('已有下划线时内核不同步且有未解析 OSC 8：不替换已画集合，借下一帧整体替换', () => {
    const harness = createHarness();
    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(1);

    harness.view.synced = false;
    harness.setUnresolved(true);
    harness.setSegments([]);
    harness.overlay.update(0);
    expect(harness.calls.renders).toBe(1);
    expect(harness.drawn).toHaveLength(1);
    expect(harness.cleared()).toBe(0);

    harness.view.synced = true;
    harness.overlay.afterRows(harness.view);
    harness.setUnresolved(false);
    const other = { row: 0, startCol: 0, endCol: 2 };
    harness.setSegments([LINK_SEGMENT, other]);
    harness.overlay.afterRender(0, screen([2], { 2: 'changed' }));
    expect(harness.drawn).toHaveLength(2);
    expect(harness.drawn.at(-1)).toEqual([LINK_SEGMENT, other]);
  });

  test('借帧补画那次即使仍不同步也整体替换，不再顺延（不会饿死）', () => {
    const harness = createHarness();
    harness.overlay.update(0);
    harness.view.synced = false;
    harness.setUnresolved(true);
    harness.overlay.update(0);

    harness.view.synced = true;
    harness.overlay.afterRows(harness.view);
    harness.view.synced = false;
    const other = { row: 0, startCol: 0, endCol: 2 };
    harness.setSegments([other]);
    harness.overlay.afterRender(0, screen());
    expect(harness.drawn.at(-1)).toEqual([other]);
  });

  test('cancel 丢弃挂起的预热请求', () => {
    const harness = createHarness();
    harness.view.synced = false;
    harness.setUnresolved(true);
    harness.overlay.update(0);
    harness.overlay.cancel();
    harness.view.synced = true;
    harness.overlay.afterRows(harness.view);
    expect(harness.calls.warm).toBe(1);
  });
});

describe('TerminalLinkOverlay OSC 8 段整屏上移', () => {
  const DOCS = 'https://example.com/docs';
  const shifted = () => explicitRows(screen([0, 1, 2, 3], { 1: LINK_LINE, 2: 'row 3', 3: '' }));

  function drawnExplicit() {
    const harness = createHarness();
    harness.view.rows = explicitRows(screen());
    harness.uris.set(2, DOCS);
    harness.overlay.update(0);
    expect(harness.drawn).toHaveLength(1);
    harness.uris.clear();
    harness.uris.set(1, DOCS);
    return harness;
  }

  test('内核同步且目标行 URI 相同：当帧搬到新行，不清层', () => {
    const harness = drawnExplicit();
    harness.overlay.afterRender(0, shifted());
    expect(harness.cleared()).toBe(0);
    expect(harness.drawn.at(-1)).toEqual([{ ...LINK_SEGMENT, row: 1 }]);
  });

  test('内核不同步：不读 URI，丢弃该段', () => {
    const harness = drawnExplicit();
    const reads = harness.calls.uriReads;
    harness.view.synced = false;
    harness.overlay.afterRender(0, shifted());
    expect(harness.calls.uriReads).toBe(reads);
    expect(harness.cleared()).toBe(1);
  });

  test('目标行 URI 不同：丢弃该段', () => {
    const harness = drawnExplicit();
    harness.uris.set(1, 'javascript:alert(1)');
    harness.overlay.afterRender(0, shifted());
    expect(harness.cleared()).toBe(1);
  });
});
