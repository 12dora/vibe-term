import type {
  GatewayHistoryCursor,
  GatewayPaneHistoryPage,
  GatewayPaneScreenSnapshot,
  GatewayRebaseReason,
  GatewayTerminalData,
} from './transport-types';

const DEFAULT_MAX_REPLAY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_HISTORY_BYTES = 10_000 * 200;
const MAX_HISTORY_PAGES = 22;
const MAX_HISTORY_LINES = 10_000;

interface PaneReplay {
  paneEpoch: Uint8Array;
  nextSeq: bigint;
  historyCursor: GatewayHistoryCursor;
  firstBeforeLine: number;
  /** 分页已到头，帧留给渲染面推迟的最后一次重写（见 deferred / release） */
  finished: boolean;
  frames: GatewayTerminalData[];
  bytes: number;
  historyBytes: number;
  historyPages: number;
  historyLines: number;
}

export interface CanonicalHistoryReplay {
  tracked: boolean;
  valid: boolean;
  /**
   * 旧回包，直接丢弃：页属于更早一次首屏的 history 会话（新快照已换了 historyEpoch），
   * 或是本会话已收区间的重复页（超时重发后迟到的原回包），或分页结束后才到。
   */
  stale?: boolean;
  /** 这一页结束了分页：渲染面重写后调 release 停止跟踪，推迟重写则留着帧等 deferred */
  final?: boolean;
  frames: readonly GatewayTerminalData[];
  reason?: GatewayRebaseReason;
}

function paneKey(deviceId: string, paneId: string): string {
  return `${deviceId}:${paneId}`;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function cursorContinues(page: GatewayPaneHistoryPage, cursor: GatewayHistoryCursor): boolean {
  return (
    bytesEqual(page.paneEpoch, cursor.paneEpoch) &&
    bytesEqual(page.historyEpoch, cursor.historyEpoch) &&
    page.lineEnd === cursor.beforeLine &&
    page.lineStart <= page.lineEnd &&
    (!page.nextCursor ||
      (bytesEqual(page.nextCursor.paneEpoch, page.paneEpoch) &&
        bytesEqual(page.nextCursor.historyEpoch, page.historyEpoch) &&
        page.nextCursor.beforeLine === page.lineStart))
  );
}

function isReceivedRange(page: GatewayPaneHistoryPage, state: PaneReplay): boolean {
  return (
    bytesEqual(page.paneEpoch, state.paneEpoch) &&
    page.lineEnd > state.historyCursor.beforeLine &&
    page.lineEnd <= state.firstBeforeLine
  );
}

export class CanonicalLiveReplay {
  private readonly panes = new Map<string, PaneReplay>();
  private readonly invalidPanes = new Map<string, GatewayRebaseReason>();
  private totalBytes = 0;

  constructor(
    private readonly maxBytes = DEFAULT_MAX_REPLAY_BYTES,
    private readonly maxTotalBytes = DEFAULT_MAX_TOTAL_REPLAY_BYTES
  ) {}

  begin(snapshot: GatewayPaneScreenSnapshot): void {
    const key = paneKey(snapshot.deviceId, snapshot.paneId);
    this.deletePane(key);
    this.invalidPanes.delete(key);
    if (!snapshot.historyCursor) {
      return;
    }
    this.panes.set(key, {
      paneEpoch: new Uint8Array(snapshot.paneEpoch),
      nextSeq: snapshot.baseSeq,
      historyCursor: {
        paneEpoch: new Uint8Array(snapshot.historyCursor.paneEpoch),
        historyEpoch: new Uint8Array(snapshot.historyCursor.historyEpoch),
        beforeLine: snapshot.historyCursor.beforeLine,
      },
      firstBeforeLine: snapshot.historyCursor.beforeLine,
      finished: false,
      frames: [],
      bytes: 0,
      historyBytes: 0,
      historyPages: 0,
      historyLines: 0,
    });
  }

  capture(frame: GatewayTerminalData): GatewayRebaseReason | null {
    if (
      frame.paneEpoch === undefined ||
      frame.seqStart === undefined ||
      frame.seqEnd === undefined
    ) {
      return null;
    }
    const key = paneKey(frame.deviceId, frame.paneId);
    if (this.invalidPanes.has(key)) return null;
    const state = this.panes.get(key);
    if (!state) return null;
    if (!bytesEqual(state.paneEpoch, frame.paneEpoch)) {
      this.deletePane(key);
      return 'epoch_changed';
    }
    if (frame.seqEnd <= state.nextSeq) return null;
    let seqStart = frame.seqStart;
    let data = frame.data;
    if (seqStart < state.nextSeq) {
      const offset = Number(state.nextSeq - seqStart);
      data = data.subarray(offset);
      seqStart = state.nextSeq;
    }
    if (seqStart !== state.nextSeq || frame.seqEnd - seqStart !== BigInt(data.byteLength)) {
      this.deletePane(key);
      return 'pane_gap';
    }
    if (state.bytes + data.byteLength > this.maxBytes) {
      this.invalidatePane(frame.deviceId, frame.paneId, 'resource_exhausted');
      return null;
    }
    this.evictForTotalBudget(key, data.byteLength);
    if (this.totalBytes + data.byteLength > this.maxTotalBytes) {
      this.invalidatePane(frame.deviceId, frame.paneId, 'resource_exhausted');
      return null;
    }
    state.frames.push({
      ...frame,
      paneEpoch: new Uint8Array(frame.paneEpoch),
      seqStart,
      seqEnd: frame.seqEnd,
      data: new Uint8Array(data),
    });
    state.bytes += data.byteLength;
    this.totalBytes += data.byteLength;
    state.nextSeq = frame.seqEnd;
    this.panes.delete(key);
    this.panes.set(key, state);
    return null;
  }

  historyPage(page: GatewayPaneHistoryPage): CanonicalHistoryReplay {
    const key = paneKey(page.deviceId, page.paneId);
    const invalid = this.invalidPanes.get(key);
    if (invalid) return { tracked: true, valid: false, frames: [], reason: invalid };
    const state = this.panes.get(key);
    if (!state) return { tracked: false, valid: true, frames: [] };
    if (
      !bytesEqual(page.historyEpoch, state.historyCursor.historyEpoch) ||
      state.finished ||
      isReceivedRange(page, state)
    ) {
      return { tracked: true, valid: true, stale: true, frames: [] };
    }
    if (
      !bytesEqual(state.paneEpoch, page.paneEpoch) ||
      !cursorContinues(page, state.historyCursor)
    ) {
      return { tracked: true, valid: false, frames: [], reason: 'cache_evicted' };
    }
    // 与 TerminalSurface 的 history 预算一一对应：渲染面在这一页停止分页并做最后一次重排，
    // 重排后要回放快照以来的全部 live 帧，所以先交出帧；是否停止跟踪取决于渲染面这次是否真的重写了。
    const frames = [...state.frames];
    if (
      state.historyPages >= MAX_HISTORY_PAGES ||
      state.historyBytes + page.data.byteLength > MAX_HISTORY_BYTES
    ) {
      state.finished = true;
      return { tracked: true, valid: true, final: true, frames };
    }
    state.historyPages += 1;
    state.historyBytes += page.data.byteLength;
    state.historyLines += Math.max(0, page.lineEnd - page.lineStart);
    if (page.nextCursor && state.historyLines < MAX_HISTORY_LINES) {
      state.historyCursor = {
        paneEpoch: new Uint8Array(page.nextCursor.paneEpoch),
        historyEpoch: new Uint8Array(page.nextCursor.historyEpoch),
        beforeLine: page.nextCursor.beforeLine,
      };
      return { tracked: true, valid: true, frames };
    }
    state.finished = true;
    return { tracked: true, valid: true, final: true, frames };
  }

  /** 分页已结束、等待推迟重写的 pane：交出快照以来的全部 live 帧 */
  deferred(deviceId: string, paneId: string): CanonicalHistoryReplay {
    const key = paneKey(deviceId, paneId);
    const invalid = this.invalidPanes.get(key);
    if (invalid) return { tracked: true, valid: false, frames: [], reason: invalid };
    const state = this.panes.get(key);
    if (!state?.finished) return { tracked: false, valid: true, frames: [] };
    return { tracked: true, valid: true, frames: [...state.frames] };
  }

  /** 最后一次重写已完成：停止跟踪，之后的 live 帧不再占回放预算 */
  release(deviceId: string, paneId: string): void {
    const key = paneKey(deviceId, paneId);
    if (this.panes.get(key)?.finished) this.deletePane(key);
  }

  invalidatePane(deviceId: string, paneId: string, reason: GatewayRebaseReason): void {
    const key = paneKey(deviceId, paneId);
    this.deletePane(key);
    this.invalidPanes.set(key, reason);
  }

  clearPane(deviceId: string, paneId: string): void {
    const key = paneKey(deviceId, paneId);
    this.deletePane(key);
    this.invalidPanes.delete(key);
  }

  clearDevice(deviceId: string): void {
    const prefix = `${deviceId}:`;
    for (const key of this.panes.keys()) {
      if (key.startsWith(prefix)) this.deletePane(key);
    }
    for (const key of this.invalidPanes.keys()) {
      if (key.startsWith(prefix)) this.invalidPanes.delete(key);
    }
  }

  clear(): void {
    this.panes.clear();
    this.invalidPanes.clear();
    this.totalBytes = 0;
  }

  private deletePane(key: string): void {
    const state = this.panes.get(key);
    if (state) this.totalBytes -= state.bytes;
    this.panes.delete(key);
  }

  private evictForTotalBudget(currentKey: string, incomingBytes: number): void {
    for (const key of this.panes.keys()) {
      if (this.totalBytes + incomingBytes <= this.maxTotalBytes) return;
      if (key === currentKey) continue;
      this.deletePane(key);
      this.invalidPanes.set(key, 'resource_exhausted');
    }
  }
}
