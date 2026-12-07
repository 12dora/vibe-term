import { describe, expect, test } from 'bun:test';
import {
  HistoryBackfillController,
  type HistoryBackfillTimers,
  browserHistoryBackfillTimers,
  historyRequestDeadlineMs,
} from './paneHistoryRequest';

describe('historyRequestDeadlineMs', () => {
  test('keeps a 15s floor for fast or unknown links', () => {
    expect(historyRequestDeadlineMs(null)).toBe(15_000);
    expect(historyRequestDeadlineMs(undefined)).toBe(15_000);
    expect(historyRequestDeadlineMs(100)).toBe(15_000);
  });

  test('scales with latency up to a 60s ceiling', () => {
    expect(historyRequestDeadlineMs(3_000)).toBe(24_000);
    expect(historyRequestDeadlineMs(10_000)).toBe(60_000);
  });
});

interface Cursor {
  beforeLine: number;
}

interface BackfillHarness {
  controller: HistoryBackfillController<Cursor>;
  requests: Cursor[];
  flushes: number;
  deferredApplies: number;
  cursor: Cursor | null;
  visible: boolean;
  scrolledUp: boolean;
  altScreen: boolean;
  armedDeadlines: number[];
  runIdle(): void;
  pendingIdle(): number;
  fireDeadline(): void;
  pendingDeadlines(): number;
}

function createHarness(options: { visible?: boolean } = {}): BackfillHarness {
  const deadlines = new Map<number, () => void>();
  const idles = new Map<number, () => void>();
  let nextId = 1;
  const fakeTimers: HistoryBackfillTimers = {
    setTimeout: (handler, ms) => {
      const id = nextId;
      nextId += 1;
      deadlines.set(id, handler);
      harness.armedDeadlines.push(ms);
      return id;
    },
    clearTimeout: (id) => {
      deadlines.delete(id);
    },
    requestIdle: (handler) => {
      const id = nextId;
      nextId += 1;
      idles.set(id, handler);
      return id;
    },
    cancelIdle: (id) => {
      idles.delete(id);
    },
  };

  const harness: BackfillHarness = {
    controller: undefined as unknown as HistoryBackfillController<Cursor>,
    requests: [],
    flushes: 0,
    deferredApplies: 0,
    cursor: { beforeLine: 1000 },
    visible: options.visible ?? true,
    scrolledUp: false,
    altScreen: false,
    armedDeadlines: [],
    runIdle: () => {
      const entries = [...idles.values()];
      idles.clear();
      for (const handler of entries) handler();
    },
    pendingIdle: () => idles.size,
    fireDeadline: () => {
      const entries = [...deadlines.values()];
      deadlines.clear();
      for (const handler of entries) handler();
    },
    pendingDeadlines: () => deadlines.size,
  };

  harness.controller = new HistoryBackfillController<Cursor>({
    isVisible: () => harness.visible,
    getCursor: () => harness.cursor,
    isAltScreen: () => harness.altScreen,
    isScrolledUp: () => harness.scrolledUp,
    flushPending: () => {
      harness.flushes += 1;
      return true;
    },
    applyDeferred: () => {
      harness.deferredApplies += 1;
    },
    request: (cursor) => {
      harness.requests.push(cursor);
    },
    deadlineMs: () => 20_000,
    timers: fakeTimers,
  });
  return harness;
}

describe('HistoryBackfillController', () => {
  test('空闲前不请求，空闲后发第一页', () => {
    const harness = createHarness();
    harness.controller.schedule();
    expect(harness.requests).toHaveLength(0);

    harness.runIdle();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }]);
    expect(harness.armedDeadlines).toEqual([20_000]);
  });

  test('重复 schedule 只排一个空闲任务', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.controller.schedule();
    expect(harness.pendingIdle()).toBe(1);
  });

  test('页到达后立刻续发下一页，直到游标为空；期间不落地', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();

    harness.cursor = { beforeLine: 500 };
    harness.controller.handlePageArrived();
    harness.cursor = { beforeLine: 100 };
    harness.controller.handlePageArrived();
    harness.cursor = null;
    harness.controller.handlePageArrived();

    expect(harness.requests).toEqual([
      { beforeLine: 1000 },
      { beforeLine: 500 },
      { beforeLine: 100 },
    ]);
    expect(harness.flushes).toBe(0);
    expect(harness.pendingDeadlines()).toBe(0);
  });

  test('在途期间不重复请求同一游标', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toHaveLength(1);
  });

  test('续发时上一条请求的放弃计时器被换掉，不留悬空定时器', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    harness.cursor = { beforeLine: 500 };
    harness.controller.handlePageArrived();
    expect(harness.pendingDeadlines()).toBe(1);
  });

  test('取的过程中用户向上滚动：该页到达时先落地一次，之后到达的页不再落地', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();

    harness.scrolledUp = true;
    harness.cursor = { beforeLine: 500 };
    harness.controller.handlePageArrived();
    expect(harness.flushes).toBe(1);
    expect(harness.requests).toHaveLength(2);

    harness.cursor = { beforeLine: 100 };
    harness.controller.handlePageArrived();
    expect(harness.flushes).toBe(1);
    expect(harness.requests).toHaveLength(3);
  });

  test('新快照落地后重新计一次部分落地', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    harness.scrolledUp = true;
    harness.controller.handlePageArrived();
    expect(harness.flushes).toBe(1);

    harness.cursor = { beforeLine: 2000 };
    harness.controller.handleSnapshot();
    harness.runIdle();
    harness.controller.handlePageArrived();
    expect(harness.flushes).toBe(2);
  });

  test('旧快照的请求在途时来了新快照：在途标记作废，立即用新游标重新开始', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }]);

    // 旧请求的回包按 historyEpoch 当作旧回包丢弃，永远不会走 handlePageArrived
    harness.cursor = { beforeLine: 3000 };
    harness.controller.handleSnapshot();
    expect(harness.pendingDeadlines()).toBe(0);
    harness.runIdle();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }, { beforeLine: 3000 }]);
  });

  test('handlePageArrived 报告这次到达是否落地过', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.controller.handlePageArrived()).toBe(false);
    harness.scrolledUp = true;
    expect(harness.controller.handlePageArrived()).toBe(true);
    expect(harness.controller.handlePageArrived()).toBe(false);
  });

  test('放弃时限到点后由退避定时器重发，期间 schedule 不抢跑', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    harness.controller.schedule();
    expect(harness.pendingIdle()).toBe(0);

    harness.fireDeadline();
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toHaveLength(1);

    harness.fireDeadline();
    expect(harness.requests).toHaveLength(2);
  });

  test('在途请求超时：按指数退避用同一游标重发，最多 5 次', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }]);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      harness.armedDeadlines.length = 0;
      harness.fireDeadline();
      expect(harness.armedDeadlines).toEqual([1000 * 2 ** attempt]);
      harness.fireDeadline();
      expect(harness.requests).toHaveLength(attempt + 2);
      expect(harness.requests.at(-1)).toEqual({ beforeLine: 1000 });
    }
    harness.fireDeadline();
    expect(harness.pendingDeadlines()).toBe(0);
    expect(harness.requests).toHaveLength(6);

    // 放弃后由外部 schedule（重新可见 / 新快照）重新开始，退避从头计
    harness.armedDeadlines.length = 0;
    harness.controller.schedule();
    harness.runIdle();
    harness.fireDeadline();
    expect(harness.armedDeadlines).toEqual([20_000, 1000]);
  });

  test('退避期间页到达（迟到的原回包）：撤掉重发并清零退避', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    harness.fireDeadline();
    expect(harness.pendingDeadlines()).toBe(1);

    harness.cursor = { beforeLine: 500 };
    harness.controller.handlePageArrived();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }, { beforeLine: 500 }]);
    expect(harness.pendingDeadlines()).toBe(1);

    harness.armedDeadlines.length = 0;
    harness.fireDeadline();
    expect(harness.armedDeadlines).toEqual([1000]);
  });

  test('退避等待期间外部 schedule（切回 tab / 退出备用屏）不绕过退避', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();
    harness.fireDeadline();
    expect(harness.pendingDeadlines()).toBe(1);

    harness.controller.schedule();
    expect(harness.pendingIdle()).toBe(0);
    harness.runIdle();
    expect(harness.requests).toHaveLength(1);

    harness.fireDeadline();
    expect(harness.requests).toHaveLength(2);
  });

  test('主屏上续取前先补推迟的落地；备用屏里不补', () => {
    const harness = createHarness();
    harness.altScreen = true;
    harness.cursor = null;
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.deferredApplies).toBe(0);

    harness.altScreen = false;
    harness.controller.handleOutput();
    harness.runIdle();
    expect(harness.deferredApplies).toBe(1);
    expect(harness.requests).toHaveLength(0);
  });

  test('没有游标（无更多历史）时不请求', () => {
    const harness = createHarness();
    harness.cursor = null;
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toHaveLength(0);
  });

  test('渲染挂起（保活池里的隐藏 pane）时不请求，重新可见后接着取', () => {
    const harness = createHarness({ visible: false });
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toHaveLength(0);

    harness.visible = true;
    harness.controller.schedule();
    harness.runIdle();
    expect(harness.requests).toHaveLength(1);
  });

  test('取的过程中被挂起：到达的页不再续发', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();

    harness.visible = false;
    for (let index = 0; index < 5; index += 1) {
      harness.cursor = { beforeLine: 500 - index };
      harness.controller.handlePageArrived();
    }
    expect(harness.requests).toHaveLength(1);
  });

  test('备用屏里不请求，退出后第一条 live 输出即接着取', () => {
    const harness = createHarness();
    harness.altScreen = true;
    harness.controller.schedule();
    harness.runIdle();
    harness.controller.handleOutput();
    expect(harness.requests).toHaveLength(0);

    harness.controller.handleOutput();
    expect(harness.pendingIdle()).toBe(0);

    harness.altScreen = false;
    harness.controller.handleOutput();
    harness.runIdle();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }]);
  });

  test('取的过程中进入备用屏：到达的页不再续发，退出后接着取', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.runIdle();

    harness.altScreen = true;
    harness.cursor = { beforeLine: 500 };
    harness.controller.handlePageArrived();
    expect(harness.requests).toHaveLength(1);

    harness.altScreen = false;
    harness.controller.handleOutput();
    harness.runIdle();
    expect(harness.requests).toEqual([{ beforeLine: 1000 }, { beforeLine: 500 }]);
  });

  test('没有被备用屏挡住时 handleOutput 不查模式位', () => {
    const harness = createHarness();
    let queries = 0;
    const controller = new HistoryBackfillController<Cursor>({
      isVisible: () => true,
      getCursor: () => null,
      isAltScreen: () => {
        queries += 1;
        return false;
      },
      isScrolledUp: () => false,
      flushPending: () => false,
      applyDeferred: () => {},
      request: () => {},
      deadlineMs: () => 1,
    });
    controller.handleOutput();
    expect(queries).toBe(0);
    expect(harness.requests).toHaveLength(0);
  });

  test('dispose 取消排队的空闲任务与放弃计时器', () => {
    const harness = createHarness();
    harness.controller.schedule();
    harness.controller.dispose();
    expect(harness.pendingIdle()).toBe(0);

    const other = createHarness();
    other.controller.schedule();
    other.runIdle();
    other.controller.dispose();
    expect(other.pendingDeadlines()).toBe(0);
    other.controller.schedule();
    expect(other.pendingIdle()).toBe(0);
  });
});

describe('browserHistoryBackfillTimers 空闲回调检测', () => {
  function withWindow(stub: Record<string, unknown>, run: () => void): void {
    const previous = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = stub;
    try {
      run();
    } finally {
      (globalThis as { window?: unknown }).window = previous;
    }
  }

  test('requestIdleCallback 与 cancelIdleCallback 齐全才走空闲回调', () => {
    const calls: string[] = [];
    withWindow(
      {
        requestIdleCallback: () => {
          calls.push('requestIdle');
          return 7;
        },
        cancelIdleCallback: (id: number) => calls.push(`cancelIdle:${id}`),
        setTimeout: () => 1,
        clearTimeout: (id: number) => calls.push(`clear:${id}`),
      },
      () => {
        expect(browserHistoryBackfillTimers.requestIdle(() => {})).toBe(7);
        browserHistoryBackfillTimers.cancelIdle(7);
      }
    );
    expect(calls).toEqual(['requestIdle', 'cancelIdle:7']);
  });

  test('只有 requestIdleCallback 没有 cancelIdleCallback（旧 Safari）：整体退回 setTimeout', () => {
    const calls: string[] = [];
    withWindow(
      {
        requestIdleCallback: () => {
          calls.push('requestIdle');
          return 7;
        },
        setTimeout: (_handler: () => void, ms: number) => {
          calls.push(`timeout:${ms}`);
          return 9;
        },
        clearTimeout: (id: number) => calls.push(`clear:${id}`),
      },
      () => {
        expect(browserHistoryBackfillTimers.requestIdle(() => {})).toBe(9);
        browserHistoryBackfillTimers.cancelIdle(9);
      }
    );
    expect(calls).toEqual(['timeout:200', 'clear:9']);
  });
});
