import { describe, expect, test } from 'bun:test';
import { CanonicalLiveReplay } from './canonical-live-replay';
import type { GatewayPaneScreenSnapshot, GatewayTerminalData } from './transport-types';

const PANE_EPOCH = new Uint8Array(16).fill(1);
const HISTORY_EPOCH = new Uint8Array(16).fill(2);

function screen(paneId: string): GatewayPaneScreenSnapshot {
  return {
    deviceId: 'device-a',
    paneId,
    paneEpoch: PANE_EPOCH,
    baseSeq: 0n,
    rows: 24,
    cols: 80,
    modes: 0,
    data: new Uint8Array(),
    historyCursor: {
      paneEpoch: PANE_EPOCH,
      historyEpoch: HISTORY_EPOCH,
      beforeLine: 10,
    },
  };
}

function live(paneId: string, seqStart: bigint, bytes: number): GatewayTerminalData {
  return {
    deviceId: 'device-a',
    paneId,
    paneEpoch: PANE_EPOCH,
    seqStart,
    seqEnd: seqStart + BigInt(bytes),
    data: new Uint8Array(bytes).fill(1),
  };
}

describe('CanonicalLiveReplay', () => {
  test('evicts an older pane when the total budget fills without starving the active pane', () => {
    const replay = new CanonicalLiveReplay(4, 6);
    replay.begin(screen('%1'));
    replay.begin(screen('%2'));
    replay.begin(screen('%3'));
    expect(replay.capture(live('%1', 0n, 3))).toBeNull();
    expect(replay.capture(live('%2', 0n, 3))).toBeNull();

    expect(replay.capture(live('%3', 0n, 2))).toBeNull();
    expect(replay.capture(live('%3', 2n, 1))).toBeNull();

    expect(
      replay.historyPage({
        deviceId: 'device-a',
        paneId: '%1',
        paneEpoch: PANE_EPOCH,
        historyEpoch: HISTORY_EPOCH,
        lineStart: 0,
        lineEnd: 10,
        truncated: false,
        data: new Uint8Array(),
        nextCursor: null,
      })
    ).toMatchObject({ tracked: true, valid: false, reason: 'resource_exhausted' });
    expect(
      replay
        .historyPage({
          deviceId: 'device-a',
          paneId: '%3',
          paneEpoch: PANE_EPOCH,
          historyEpoch: HISTORY_EPOCH,
          lineStart: 0,
          lineEnd: 10,
          truncated: false,
          data: new Uint8Array(),
          nextCursor: null,
        })
        .frames.map((frame) => frame.data.byteLength)
    ).toEqual([2, 1]);
  });

  function page(
    lineStart: number,
    lineEnd: number,
    bytes: number,
    historyEpoch: Uint8Array = HISTORY_EPOCH
  ) {
    return {
      deviceId: 'device-a',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      historyEpoch,
      lineStart,
      lineEnd,
      truncated: false,
      data: new Uint8Array(bytes),
      nextCursor:
        lineStart > 0 ? { paneEpoch: PANE_EPOCH, historyEpoch, beforeLine: lineStart } : null,
    };
  }

  function deepScreen(beforeLine: number): GatewayPaneScreenSnapshot {
    return {
      ...screen('%1'),
      historyCursor: { paneEpoch: PANE_EPOCH, historyEpoch: HISTORY_EPOCH, beforeLine },
    };
  }

  test('页数上限触顶的那一页仍交出快照以来的 live 帧，供最终重排后回放', () => {
    const replay = new CanonicalLiveReplay();
    replay.begin(deepScreen(100));
    expect(replay.capture(live('%1', 0n, 3))).toBeNull();
    for (let index = 0; index < 22; index += 1) {
      expect(replay.historyPage(page(99 - index, 100 - index, 1)).valid).toBe(true);
    }
    const capped = replay.historyPage(page(77, 78, 1));
    expect(capped).toMatchObject({ tracked: true, valid: true, final: true });
    expect(capped.frames.map((frame) => frame.data.byteLength)).toEqual([3]);
    replay.release('device-a', '%1');
    expect(replay.historyPage(page(76, 77, 1)).tracked).toBe(false);
  });

  test('字节上限触顶的那一页仍交出 live 帧', () => {
    const replay = new CanonicalLiveReplay();
    replay.begin(deepScreen(100));
    expect(replay.capture(live('%1', 0n, 5))).toBeNull();
    expect(replay.historyPage(page(90, 100, 1_999_999)).frames).toHaveLength(1);
    const capped = replay.historyPage(page(80, 90, 2));
    expect(capped.final).toBe(true);
    expect(capped.frames.map((frame) => frame.data.byteLength)).toEqual([5]);
    replay.release('device-a', '%1');
    expect(replay.historyPage(page(70, 80, 1)).tracked).toBe(false);
  });

  test('取满 10000 行即停止跟踪，不再缓存之后的 live 帧', () => {
    const replay = new CanonicalLiveReplay(4, 4);
    replay.begin(deepScreen(20_000));
    expect(replay.capture(live('%1', 0n, 1))).toBeNull();
    const last = replay.historyPage(page(10_000, 20_000, 1));
    expect(last.final).toBe(true);
    expect(last.frames.map((frame) => frame.data.byteLength)).toEqual([1]);
    replay.release('device-a', '%1');

    replay.begin(screen('%2'));
    expect(replay.capture(live('%2', 0n, 3))).toBeNull();
    expect(replay.capture(live('%1', 1n, 2))).toBeNull();
    // %1 已不跟踪：它之后的 live 帧不再占总预算，也就不会把正在回填的 %2 挤掉
    expect(replay.historyPage({ ...page(0, 10, 0), paneId: '%2' }).valid).toBe(true);
  });

  test('historyEpoch 不同的页是旧会话的在途回包：标记 stale，不判断链', () => {
    const replay = new CanonicalLiveReplay();
    replay.begin(deepScreen(100));
    expect(replay.historyPage(page(90, 120, 1, new Uint8Array(16).fill(9)))).toMatchObject({
      tracked: true,
      valid: true,
      stale: true,
      frames: [],
    });
    expect(replay.historyPage(page(90, 100, 1)).valid).toBe(true);
  });

  test('最后一页没被重写（备用屏里推迟）：继续跟踪，deferred 交出快照以来的全部帧，release 后停止', () => {
    const replay = new CanonicalLiveReplay();
    replay.begin(deepScreen(100));
    expect(replay.capture(live('%1', 0n, 2))).toBeNull();
    expect(replay.deferred('device-a', '%1').tracked).toBe(false);
    expect(replay.historyPage(page(0, 100, 1))).toMatchObject({ final: true, valid: true });
    expect(replay.capture(live('%1', 2n, 3))).toBeNull();

    const deferred = replay.deferred('device-a', '%1');
    expect(deferred).toMatchObject({ tracked: true, valid: true });
    expect(deferred.frames.map((frame) => frame.data.byteLength)).toEqual([2, 3]);
    // 分页结束后才到的页一律当旧回包
    expect(replay.historyPage(page(0, 100, 1)).stale).toBe(true);

    replay.release('device-a', '%1');
    expect(replay.deferred('device-a', '%1').tracked).toBe(false);
  });

  test('推迟期间回放缓存超限：deferred 报失效，由注册表走 rebase', () => {
    const replay = new CanonicalLiveReplay(4, 8);
    replay.begin(deepScreen(100));
    replay.historyPage(page(0, 100, 1));
    expect(replay.capture(live('%1', 0n, 5))).toBeNull();
    expect(replay.deferred('device-a', '%1')).toMatchObject({
      valid: false,
      reason: 'resource_exhausted',
    });
  });

  test('已收区间的重复页（超时重发后迟到的原回包）是旧回包，不判断链', () => {
    const replay = new CanonicalLiveReplay();
    replay.begin(deepScreen(100));
    expect(replay.historyPage(page(90, 100, 1)).valid).toBe(true);
    expect(replay.historyPage(page(90, 100, 1))).toMatchObject({ valid: true, stale: true });
    expect(replay.historyPage(page(80, 90, 1))).toMatchObject({ valid: true });
    expect(replay.historyPage(page(70, 81, 1))).toMatchObject({ stale: true });
    expect(replay.historyPage(page(70, 101, 1))).toMatchObject({
      valid: false,
      reason: 'cache_evicted',
    });
  });
});
