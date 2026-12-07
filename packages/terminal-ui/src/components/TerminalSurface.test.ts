import { describe, expect, test } from 'bun:test';
import { EMPTY_PANE_MODE_FLAGS, PANE_MODE_FLAGS_PRESENT, encodePaneModes } from '@vibeterm/shared';
import type {
  GatewayHistoryCursor,
  GatewayPaneHistoryPage,
  GatewayPaneScreenSnapshot,
  GatewayRebaseReason,
} from '@vibeterm/ws-client';
import {
  type SnapshotWriteOptions,
  TerminalSurface,
  type TerminalSurfaceTarget,
} from './TerminalSurface';
import {
  type CanonicalSnapshotTarget,
  restoreCanonicalViewport,
  writeCanonicalSnapshot,
  writeLiveOutput,
} from './terminal-snapshot';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PREFIX = '\x1b[2J\x1b[H';
const PANE_EPOCH = new Uint8Array([1]);
const HISTORY_EPOCH = new Uint8Array([2]);

interface RecordingTarget extends CanonicalSnapshotTarget, TerminalSurfaceTarget {
  terminal: CanonicalSnapshotTarget['terminal'] & {
    exportModeSnapshot(): { altScreen1047: boolean; altScreen1049: boolean };
  };
  writes: string[];
  writeCallsPerFlush: number[];
  resets: number;
  repaints: number;
  sizes: Array<{ cols: number; rows: number }>;
  disposed: boolean;
  /** 终端是否仍在上报 1003 悬停；reset / clear 关掉，restoreModeSnapshot 按位图重设 */
  hoverReporting: boolean;
  mouseClears: number;
  scrolls: number[];
  /** 记录 write / scrollLines 的先后，用于断言还原发生在 live 回放之后 */
  calls: string[];
  /** 可写的视口模型：测试用它模拟「用户已经滚上去」 */
  active: { viewportY: number; baseY: number };
  setViewport(distanceFromBottom: number): void;
  altScreen: boolean;
}

function createTarget(): RecordingTarget {
  const active = { viewportY: 0, baseY: 0 };
  const target: RecordingTarget = {
    active,
    setViewport: (distanceFromBottom) => {
      active.baseY = 1000;
      active.viewportY = 1000 - distanceFromBottom;
    },
    altScreen: false,
    writes: [],
    writeCallsPerFlush: [],
    resets: 0,
    repaints: 0,
    sizes: [],
    disposed: false,
    hoverReporting: false,
    mouseClears: 0,
    scrolls: [],
    calls: [],
    liveOutputEndedWithCR: false,
    dispose: () => {
      target.disposed = true;
    },
    terminal: {
      buffer: { active },
      reset: () => {
        target.resets += 1;
        target.writeCallsPerFlush.push(0);
        target.calls.push('reset');
        target.hoverReporting = false;
        // 真实终端 reset 之后视口回到底部
        active.viewportY = 0;
        active.baseY = 0;
      },
      resize: (cols, rows) => {
        target.sizes.push({ cols, rows });
      },
      write: (data) => {
        target.writes.push(typeof data === 'string' ? data : decoder.decode(data));
        const index = target.writeCallsPerFlush.length - 1;
        if (index >= 0) target.writeCallsPerFlush[index] += 1;
        target.calls.push('write');
      },
      exportModeSnapshot: () => ({
        altScreen1047: false,
        altScreen1049: target.altScreen,
      }),
      restoreModeSnapshot: (modes) => {
        target.hoverReporting = modes.mouseAny;
      },
      clearMouseTrackingModes: () => {
        target.mouseClears += 1;
        target.hoverReporting = false;
      },
      forceFullRepaint: () => {
        target.repaints += 1;
        target.calls.push('repaint');
      },
      scrollLines: (amount) => {
        target.scrolls.push(amount);
        target.calls.push('scrollLines');
        return true;
      },
    },
  };
  return target;
}

interface Harness {
  surface: TerminalSurface<RecordingTarget>;
  target: RecordingTarget;
  recoveries: GatewayRebaseReason[];
  applied: Array<GatewayPaneScreenSnapshot | null>;
  stream(): string;
  // 视口还原的微任务同样由测试显式驱动
  runViewportRestores(): void;
}

async function createHarness(options?: {
  maxHistoryPages?: number;
  maxHistoryBytes?: number;
  maxHistoryLines?: number;
}): Promise<Harness> {
  const target = createTarget();
  const recoveries: GatewayRebaseReason[] = [];
  const applied: Array<GatewayPaneScreenSnapshot | null> = [];
  let restores: Array<() => void> = [];
  const surface = new TerminalSurface<RecordingTarget>({
    createTarget: async () => target,
    writeSnapshot: writeCanonicalSnapshot,
    restoreViewport: restoreCanonicalViewport,
    scheduleViewportRestore: (restore) => restores.push(restore),
    writeLive: writeLiveOutput,
    activate: () => {},
    onRecoveryRequired: (reason) => {
      recoveries.push(reason);
    },
    onSnapshotApplied: (_target, snapshot) => {
      applied.push(snapshot);
    },
    ...options,
  });
  await surface.initialize();
  return {
    surface,
    target,
    recoveries,
    applied,
    stream: () => target.writes.join(''),
    runViewportRestores: () => {
      const callbacks = restores;
      restores = [];
      for (const callback of callbacks) callback();
    },
  };
}

function cursorOf(beforeLine: number): GatewayHistoryCursor {
  return {
    paneEpoch: PANE_EPOCH,
    historyEpoch: HISTORY_EPOCH,
    beforeLine,
  };
}

function snapshotOf(body: string, historyCursor: GatewayHistoryCursor | null) {
  const snapshot: GatewayPaneScreenSnapshot = {
    deviceId: 'device-1',
    paneId: '%1',
    paneEpoch: PANE_EPOCH,
    baseSeq: 0n,
    rows: 24,
    cols: 80,
    modes: PANE_MODE_FLAGS_PRESENT,
    data: encoder.encode(body),
    historyCursor,
  };
  return snapshot;
}

function pageOf(
  lineStart: number,
  lineEnd: number,
  body: string,
  overrides: Partial<GatewayPaneHistoryPage> = {}
): GatewayPaneHistoryPage {
  return {
    deviceId: 'device-1',
    paneId: '%1',
    paneEpoch: PANE_EPOCH,
    historyEpoch: HISTORY_EPOCH,
    lineStart,
    lineEnd,
    truncated: false,
    data: encoder.encode(body),
    nextCursor: lineStart > 0 ? cursorOf(lineStart) : null,
    ...overrides,
  };
}

const SNAPSHOT_BODY = `${PREFIX}current\n`;
// gateway 分页自新到旧回溯：lineStart 递减，每一页都必须落在已渲染内容之前。
const PAGE_NEWEST = pageOf(4, 6, 'l5\nl6\n');
const PAGE_MIDDLE = pageOf(2, 4, 'l3\nl4\n');
const PAGE_OLDEST = pageOf(0, 2, 'l1\nl2\n');
/** 末页（nextCursor 为空）到达即落地，选项断言用它省掉手动 flush */
const PAGE_ONLY = pageOf(0, 6, 'l1\n');

describe('TerminalSurface history paging', () => {
  test('replace writes the snapshot body verbatim and seeds the history cursor', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));

    expect(harness.stream()).toBe(`${PREFIX}current\r\n`);
    expect(harness.target.resets).toBe(1);
    expect(harness.target.sizes).toEqual([{ cols: 80, rows: 24 }]);
    expect(harness.surface.getNextHistoryCursor()).toEqual(cursorOf(6));
    expect(harness.applied).toEqual([null, expect.anything()]);
  });

  test('renders pages oldest-first as they arrive newest-first', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));

    harness.target.writes.length = 0;
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    expect(harness.stream()).toBe('');
    harness.surface.flushPendingHistory();
    expect(harness.stream()).toBe(`${PREFIX}l5\r\nl6\r\ncurrent\r\n`);
    expect(harness.surface.getNextHistoryCursor()).toEqual(cursorOf(4));

    harness.target.writes.length = 0;
    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(true);
    harness.surface.flushPendingHistory();
    expect(harness.stream()).toBe(`${PREFIX}l3\r\nl4\r\nl5\r\nl6\r\ncurrent\r\n`);

    harness.target.writes.length = 0;
    // 末页（nextCursor 为空）直接落地
    expect(harness.surface.applyHistoryPage(PAGE_OLDEST).accepted).toBe(true);
    expect(harness.stream()).toBe(`${PREFIX}l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\ncurrent\r\n`);
    expect(harness.surface.getNextHistoryCursor()).toBeNull();
  });

  test('多页累积后只重建一次终端：reset / resize / repaint 各一次，CR 状态复位', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.liveOutputEndedWithCR = true;

    harness.surface.applyHistoryPage(PAGE_NEWEST);
    harness.surface.applyHistoryPage(PAGE_MIDDLE);
    expect(harness.surface.hasPendingHistory()).toBe(true);
    expect(harness.target.resets).toBe(1);
    harness.surface.flushPendingHistory();
    expect(harness.surface.hasPendingHistory()).toBe(false);

    expect(harness.target.resets).toBe(2);
    expect(harness.target.repaints).toBe(2);
    expect(harness.target.sizes).toHaveLength(2);
    expect(harness.target.liveOutputEndedWithCR).toBe(false);
    expect(harness.applied).toHaveLength(3);
  });

  test('22 页累积不重排，落地时只重建一次', async () => {
    const pageCount = 22;
    const harness = await createHarness({ maxHistoryPages: pageCount });
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(pageCount)));
    harness.target.resets = 0;

    // 末页 lineStart 为 0（nextCursor 为空）会立即落地，这里只喂到倒数第二页
    for (let index = pageCount; index > 1; index -= 1) {
      expect(
        harness.surface.applyHistoryPage(pageOf(index - 1, index, `l${index}\n`)).accepted
      ).toBe(true);
    }
    expect(harness.target.resets).toBe(0);

    harness.surface.flushPendingHistory();
    expect(harness.target.resets).toBe(1);
    expect(harness.surface.getDiagnosticState().historyPages).toBe(pageCount - 1);
  });

  test('history 未落地期间 live 字节直接写在当前终端上，不触发重排', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.surface.applyHistoryPage(PAGE_NEWEST);

    harness.target.writes.length = 0;
    harness.target.resets = 0;
    harness.surface.write({ deviceId: 'device-1', paneId: '%1', data: encoder.encode('next\n') });
    expect(harness.stream()).toBe('next\r\n');
    expect(harness.target.resets).toBe(0);
    expect(harness.surface.hasPendingHistory()).toBe(true);
  });

  test('备用屏里不重排：页留着，回到主屏后再落地一次', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.resets = 0;
    harness.target.altScreen = true;
    expect(harness.surface.isAlternateScreen()).toBe(true);

    harness.surface.applyHistoryPage(PAGE_NEWEST);
    harness.surface.flushPendingHistory();
    expect(harness.target.resets).toBe(0);
    expect(harness.surface.hasPendingHistory()).toBe(true);

    harness.target.altScreen = false;
    harness.surface.flushPendingHistory();
    expect(harness.target.resets).toBe(1);
    expect(harness.surface.hasPendingHistory()).toBe(false);
  });

  test('取满的末页在备用屏里到达也不重排', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.resets = 0;
    harness.target.altScreen = true;

    expect(harness.surface.applyHistoryPage(PAGE_ONLY).accepted).toBe(true);
    expect(harness.target.resets).toBe(0);
    expect(harness.surface.getNextHistoryCursor()).toBeNull();
    expect(harness.surface.hasPendingHistory()).toBe(true);
    expect(harness.surface.hasDeferredHistory()).toBe(true);

    harness.target.altScreen = false;
    expect(harness.surface.flushPendingHistory()).toBe(true);
    expect(harness.surface.hasDeferredHistory()).toBe(false);
  });

  test('分页未结束时攒着的页不算推迟落地', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.altScreen = true;
    harness.surface.applyHistoryPage(PAGE_NEWEST);
    expect(harness.surface.hasPendingHistory()).toBe(true);
    expect(harness.surface.hasDeferredHistory()).toBe(false);
  });

  test('超时重发后迟到的重复页按旧回包忽略，不触发恢复', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST)).toEqual({
      accepted: false,
      stale: true,
      rewritten: false,
    });
    expect(harness.recoveries).toEqual([]);
    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(true);
  });

  test('flushPendingHistory 没有待落地的页时不重排', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.resets = 0;

    harness.surface.flushPendingHistory();
    expect(harness.target.resets).toBe(0);
  });

  test('先落地已到齐的部分，之后到达的页累积到取满再落地一次', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.resets = 0;

    harness.surface.applyHistoryPage(PAGE_NEWEST);
    harness.surface.flushPendingHistory();
    expect(harness.target.resets).toBe(1);

    harness.surface.applyHistoryPage(PAGE_MIDDLE);
    expect(harness.target.resets).toBe(1);
    harness.surface.applyHistoryPage(PAGE_OLDEST);
    expect(harness.target.resets).toBe(2);
    expect(harness.stream().endsWith('l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\ncurrent\r\n')).toBe(true);
  });

  test('行数取满预算即视为取完：落地一次并清空游标', async () => {
    const harness = await createHarness({ maxHistoryLines: 4 });
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.resets = 0;

    harness.surface.applyHistoryPage(PAGE_NEWEST);
    expect(harness.surface.getNextHistoryCursor()).toEqual(cursorOf(4));
    expect(harness.target.resets).toBe(0);

    harness.surface.applyHistoryPage(PAGE_MIDDLE);
    expect(harness.surface.getNextHistoryCursor()).toBeNull();
    expect(harness.target.resets).toBe(1);
    expect(harness.surface.hasPendingHistory()).toBe(false);
  });

  test('alternate-screen 模式位与快照尺寸在每次重建时保持一致', async () => {
    const harness = await createHarness();
    const snapshot = snapshotOf(SNAPSHOT_BODY, cursorOf(6));
    harness.surface.replace({ ...snapshot, cols: 100, rows: 30 });
    harness.surface.applyHistoryPage(PAGE_NEWEST);
    harness.surface.flushPendingHistory();

    expect(harness.target.sizes).toEqual([
      { cols: 100, rows: 30 },
      { cols: 100, rows: 30 },
    ]);
  });

  test('applyHistoryPage 只在真正重写终端时报告 rewritten', async () => {
    const harness = await createHarness({ maxHistoryPages: 1 });
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST)).toEqual({
      accepted: true,
      stale: false,
      rewritten: false,
    });
    // 预算到顶：本页被拒，但攒着的页在这次调用里落地
    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE)).toEqual({
      accepted: false,
      stale: false,
      rewritten: true,
    });
    expect(harness.surface.flushPendingHistory()).toBe(false);
  });

  test('结构性拒绝（恢复）不算重写终端', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE)).toEqual({
      accepted: false,
      stale: false,
      rewritten: false,
    });
  });

  test('换屏前发出的请求的旧回包（historyEpoch 不同）被丢弃，不触发恢复', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    const stale = pageOf(4, 6, 'old\n', { historyEpoch: new Uint8Array([9]) });
    expect(harness.surface.applyHistoryPage(stale)).toEqual({
      accepted: false,
      stale: true,
      rewritten: false,
    });
    expect(harness.recoveries).toEqual([]);
    expect(harness.surface.getNextHistoryCursor()).toEqual(cursorOf(6));
  });

  test('恢复期间旧快照攒着的 history 不再落地，也不再分页', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.surface.applyHistoryPage(PAGE_NEWEST);
    const resets = harness.target.resets;

    harness.surface.rebase('pane_gap');

    expect(harness.surface.hasPendingHistory()).toBe(false);
    expect(harness.surface.getNextHistoryCursor()).toBeNull();
    expect(harness.surface.flushPendingHistory()).toBe(false);
    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(false);
    expect(harness.target.resets).toBe(resets);
  });

  test('无 history 时快照正文保留自带的清屏前缀', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, null));

    expect(harness.stream()).toBe(`${PREFIX}current\r\n`);
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(false);
    expect(harness.recoveries).toEqual([]);
  });

  test('乱序 / 越界的页被拒绝并触发恢复', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.writes.length = 0;

    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(false);
    expect(harness.recoveries).toEqual(['cache_evicted']);
    expect(harness.target.writes).toEqual([]);
    expect(harness.surface.getDiagnosticState().recoveryState).toBe('recovering');
  });

  test('页数上限触发时停止分页但不请求恢复', async () => {
    const harness = await createHarness({ maxHistoryPages: 1 });
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);

    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(false);
    expect(harness.recoveries).toEqual([]);
    expect(harness.surface.getNextHistoryCursor()).toBeNull();
    expect(harness.surface.getDiagnosticState().historyPages).toBe(1);
  });

  test('字节上限触发时停止分页但不请求恢复', async () => {
    const harness = await createHarness({ maxHistoryBytes: 8 });
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);

    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(false);
    expect(harness.recoveries).toEqual([]);
    expect(harness.surface.getNextHistoryCursor()).toBeNull();
    expect(harness.surface.getDiagnosticState().historyBytes).toBe(6);
  });

  test('replace 清空已累积的 history 并重新计数', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.surface.applyHistoryPage(PAGE_NEWEST);

    harness.target.writes.length = 0;
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    // 攒着的页随快照一起作废，之后 flush 也不再重建
    harness.surface.flushPendingHistory();
    expect(harness.stream()).toBe(`${PREFIX}current\r\n`);
    expect(harness.surface.getDiagnosticState().historyPages).toBe(0);
    expect(harness.surface.getDiagnosticState().historyBytes).toBe(0);
  });

  test('dispose 之后不再写终端', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.surface.dispose();
    harness.target.writes.length = 0;

    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(false);
    expect(harness.target.writes).toEqual([]);
    expect(harness.target.disposed).toBe(true);
    expect(harness.surface.getDiagnosticState().recoveryState).toBe('disposed');
  });

  test('重排选项：首屏不还原视口，history 分页还原', async () => {
    const target = createTarget();
    const seen: SnapshotWriteOptions[] = [];
    const surface = new TerminalSurface<RecordingTarget>({
      createTarget: async () => target,
      writeSnapshot: (writeTarget, snapshot, pages, options) => {
        seen.push(options);
        return writeCanonicalSnapshot(writeTarget, snapshot, pages, options);
      },
      restoreViewport: restoreCanonicalViewport,
      writeLive: writeLiveOutput,
      activate: () => {},
      onRecoveryRequired: () => {},
    });
    await surface.initialize();

    surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    expect(surface.applyHistoryPage(PAGE_ONLY).accepted).toBe(true);

    expect(seen).toEqual([{ preserveViewport: false }, { preserveViewport: true }]);
  });

  test('末页之前到达的页不重排，末页到达时只重排一次', async () => {
    const target = createTarget();
    const surface = new TerminalSurface<RecordingTarget>({
      createTarget: async () => target,
      writeSnapshot: writeCanonicalSnapshot,
      restoreViewport: restoreCanonicalViewport,
      writeLive: writeLiveOutput,
      activate: () => {},
      onRecoveryRequired: () => {},
    });
    await surface.initialize();
    surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    target.resets = 0;
    target.writes.length = 0;

    expect(surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    expect(surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(true);
    await Bun.sleep(40);
    expect(target.resets).toBe(0);

    expect(surface.applyHistoryPage(PAGE_OLDEST).accepted).toBe(true);
    expect(target.resets).toBe(1);
    expect(target.writes).toEqual([`${PREFIX}l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\ncurrent\r\n`]);
  });

  test('视口还原发生在快照后 live 回放写完之后，且整次重排只绘一次', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    // 用户已经滚到离底部 100 行；期间 gateway 又攒了几行 live（重排后由注册表回放）
    harness.target.setViewport(100);
    harness.target.calls.length = 0;
    harness.target.repaints = 0;

    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    // 注册表的顺序：onHistoryPage（此处落地）→ 回放 live 帧
    harness.surface.flushPendingHistory();
    harness.surface.write({ deviceId: 'device-1', paneId: '%1', data: encoder.encode('live\n') });

    expect(harness.target.calls).toEqual(['reset', 'write', 'write']);
    expect(harness.target.scrolls).toEqual([]);

    harness.runViewportRestores();
    expect(harness.target.calls).toEqual(['reset', 'write', 'write', 'scrollLines', 'repaint']);
    expect(harness.target.scrolls).toEqual([-100]);
    expect(harness.target.repaints).toBe(1);
  });

  test('还原未落地前再重排一次，保留最先测到的锚点', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.setViewport(100);

    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    harness.surface.flushPendingHistory();
    // 第一次重排后终端停在底部；此时读到的任何位置都不是用户真正在看的那一行
    harness.target.setViewport(7);
    expect(harness.surface.applyHistoryPage(PAGE_MIDDLE).accepted).toBe(true);
    harness.surface.flushPendingHistory();

    harness.target.scrolls.length = 0;
    harness.runViewportRestores();
    expect(harness.target.scrolls).toEqual([-100]);
  });

  test('还原前 dispose 则不再碰终端', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.setViewport(100);

    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    harness.surface.flushPendingHistory();
    harness.surface.dispose();

    harness.target.scrolls.length = 0;
    harness.runViewportRestores();
    expect(harness.target.scrolls).toEqual([]);
  });

  test('replace 作废攒着的锚点：换了一屏内容就该停在实时屏', async () => {
    const harness = await createHarness();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));
    harness.target.setViewport(100);

    expect(harness.surface.applyHistoryPage(PAGE_NEWEST).accepted).toBe(true);
    harness.surface.flushPendingHistory();
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(6)));

    harness.target.scrolls.length = 0;
    harness.runViewportRestores();
    expect(harness.target.scrolls).toEqual([]);
  });

  test('64 页累积后终端内容按行号升序排列', async () => {
    // 页数上限由默认预算决定，这里只验证排序，显式放开上限
    const harness = await createHarness({ maxHistoryPages: 64 });
    const pageCount = 64;
    harness.surface.replace(snapshotOf(SNAPSHOT_BODY, cursorOf(pageCount)));
    for (let index = pageCount; index > 0; index -= 1) {
      expect(
        harness.surface.applyHistoryPage(pageOf(index - 1, index, `l${index}\n`)).accepted
      ).toBe(true);
    }

    const lines = Array.from({ length: pageCount }, (_, index) => `l${index + 1}`);
    expect(harness.stream().endsWith(`${lines.join('\r\n')}\r\ncurrent\r\n`)).toBe(true);
    expect(harness.surface.getDiagnosticState().historyPages).toBe(pageCount);
  });
});

describe('TerminalSurface 恢复期间的鼠标上报', () => {
  const MOUSE_ANY_MODES =
    PANE_MODE_FLAGS_PRESENT | encodePaneModes({ ...EMPTY_PANE_MODE_FLAGS, mouseAll: true });

  async function harnessWithHover(): Promise<Harness> {
    const harness = await createHarness();
    harness.surface.replace({ ...snapshotOf(SNAPSHOT_BODY, cursorOf(6)), modes: MOUSE_ANY_MODES });
    expect(harness.target.hoverReporting).toBe(true);
    return harness;
  }

  test('rebase 一开始就关掉鼠标上报，悬停不再产生报告', async () => {
    const harness = await harnessWithHover();

    harness.surface.rebase('cache_evicted');

    expect(harness.target.hoverReporting).toBe(false);
    expect(harness.target.mouseClears).toBe(1);
  });

  test('恢复期间到达的 live 字节重新打开的模式会被再次关掉', async () => {
    const harness = await harnessWithHover();
    harness.surface.rebase('cache_evicted');
    harness.target.hoverReporting = true;

    harness.surface.write({ deviceId: 'device-1', paneId: '%1', data: encoder.encode('x') });

    expect(harness.target.hoverReporting).toBe(false);
  });

  test('恢复期间 history 重排不会把旧快照的鼠标位图恢复回来', async () => {
    const harness = await harnessWithHover();
    harness.surface.applyHistoryPage(PAGE_NEWEST);
    harness.surface.rebase('cache_evicted');

    harness.surface.flushPendingHistory();

    expect(harness.target.hoverReporting).toBe(false);
  });

  test('带 1003 位图的快照落地后重新开启，无位图的旧版快照保持关闭', async () => {
    const harness = await harnessWithHover();
    harness.surface.rebase('cache_evicted');

    harness.surface.replace({ ...snapshotOf(SNAPSHOT_BODY, null), modes: MOUSE_ANY_MODES });
    expect(harness.target.hoverReporting).toBe(true);

    harness.surface.rebase('cache_evicted');
    harness.surface.replace({ ...snapshotOf(SNAPSHOT_BODY, null), modes: 0 });
    expect(harness.target.hoverReporting).toBe(false);
  });

  test('快照落地后 live 字节不再触发静音', async () => {
    const harness = await harnessWithHover();
    harness.surface.rebase('cache_evicted');
    harness.surface.replace({ ...snapshotOf(SNAPSHOT_BODY, null), modes: MOUSE_ANY_MODES });
    const clears = harness.target.mouseClears;

    harness.surface.write({ deviceId: 'device-1', paneId: '%1', data: encoder.encode('x') });

    expect(harness.target.mouseClears).toBe(clears);
    expect(harness.target.hoverReporting).toBe(true);
  });
});
