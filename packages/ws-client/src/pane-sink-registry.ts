// per-pane 输出/截屏/历史分发注册表（分屏多 Terminal 实例的路由核心）
//
// 每个 Terminal 实例挂载时以 (deviceId, paneId) 注册一个 sink，卸载时注销。
// canonical feed 的 PaneData / 截屏 / 历史分页统一经本模块路由到对应实例：
// sink 未注册时缓冲有限量输出（Terminal 挂载瞬间的竞态），注册时按「先画面基线后字节」重放。

import { CanonicalLiveReplay } from './canonical-live-replay';
import { PaneOutputCoalescer, type PaneOutputCoalescerOptions } from './pane-output-coalescer';
import type {
  GatewayPaneHistoryPage,
  GatewayPaneScreenSnapshot,
  GatewayRebaseReason,
  GatewayTerminalData,
} from './transport';

/**
 * sink 处理一页 history 的结果：
 * - rewritten：本次回调重写了终端（reset 后重写快照 + history），注册表随后回放快照以来的 live 帧；
 * - deferred：最后一次落地因备用屏推迟，回放缓存留着，等 rewritePaneHistory 补上；
 * - noop：终端没被重写，也没有推迟的落地（分页结束时注册表即停止跟踪回放缓存）。
 */
export type PaneHistoryPageResult = 'rewritten' | 'deferred' | 'noop';

export interface PaneSink {
  onOutput(data: Uint8Array, frame?: GatewayTerminalData): void;
  onScreenSnapshot?(snapshot: GatewayPaneScreenSnapshot): void;
  onHistoryPage?(page: GatewayPaneHistoryPage): PaneHistoryPageResult;
  onRebase?(reason: GatewayRebaseReason): void;
}

interface PendingPaneState {
  outputs: GatewayTerminalData[];
  outputBytes: number;
  screen: GatewayPaneScreenSnapshot | null;
  historyPages: GatewayPaneHistoryPage[];
  rebase: GatewayRebaseReason | null;
}

export interface PaneSinkRegistryOptions {
  outputCoalescer?: PaneOutputCoalescerOptions;
  canonicalReplayMaxBytes?: number;
}

const MAX_PENDING_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_HISTORY_PAGES = 16;

function paneKey(deviceId: string, paneId: string): string {
  return `${deviceId}:${paneId}`;
}

// 每个 gateway 连接一份注册表实例；模块级函数代理到默认实例（单连接宿主零改动）
export class PaneSinkRegistry {
  private sinks = new Map<string, PaneSink>();
  private pending = new Map<string, PendingPaneState>();
  private readonly outputs: PaneOutputCoalescer;
  private readonly canonicalReplay: CanonicalLiveReplay;

  constructor(options: PaneSinkRegistryOptions = {}) {
    this.canonicalReplay = new CanonicalLiveReplay(options.canonicalReplayMaxBytes);
    this.outputs = new PaneOutputCoalescer((key, frame) => {
      this.sinks.get(key)?.onOutput(frame.data, frame);
    }, options.outputCoalescer);
  }

  private getPending(key: string): PendingPaneState {
    let state = this.pending.get(key);
    if (!state) {
      state = {
        outputs: [],
        outputBytes: 0,
        screen: null,
        historyPages: [],
        rebase: null,
      };
      this.pending.set(key, state);
    }
    return state;
  }

  registerPaneSink(deviceId: string, paneId: string, sink: PaneSink): () => void {
    const key = paneKey(deviceId, paneId);
    // 换绑前把攒着的字节交回上一任 sink：跨 sink 拼接会把上一任的输出写进新终端
    this.outputs.flush(key);
    this.sinks.set(key, sink);

    const state = this.pending.get(key);
    if (state) {
      this.pending.delete(key);
      if (state.rebase) sink.onRebase?.(state.rebase);
      if (state.screen) sink.onScreenSnapshot?.(state.screen);
      this.replayPendingHistory(deviceId, paneId, sink, state.historyPages);
      // 缓冲的 live 字节只有跟在画面基线（截屏）之后回放才有意义；没有基线时它们是
      // 任意时刻的流中片段，写进全新空终端只会闪现陈旧乱码（挂载后总会重新拉快照，丢弃无损）。
      if (state.screen) {
        for (const frame of state.outputs) {
          this.outputs.push(key, frame);
        }
        this.outputs.flush(key);
      }
    }

    return () => {
      if (this.sinks.get(key) === sink) {
        // 注销时把在途字节冲给正在卸载的 sink（写进已 dispose 的渲染面是安全的空操作），
        // 保持「任何 sink 状态变化都先 flush」这一条规则不出例外
        this.outputs.flush(key);
        this.sinks.delete(key);
      }
    };
  }

  dispatchPaneTerminalData(frame: GatewayTerminalData): void {
    const { deviceId, paneId } = frame;
    const key = paneKey(deviceId, paneId);

    const replayGap = this.canonicalReplay.capture(frame);
    if (replayGap) {
      this.dispatchPaneRebase(deviceId, paneId, replayGap);
      this.canonicalReplay.invalidatePane(deviceId, paneId, replayGap);
      if (replayGap !== 'resource_exhausted') return;
    }

    if (this.sinks.has(key)) {
      this.outputs.push(key, frame);
      return;
    }

    const state = this.getPending(key);
    if (state.outputBytes + frame.data.byteLength > MAX_PENDING_OUTPUT_BYTES) {
      state.outputs = [];
      state.outputBytes = 0;
      state.screen = null;
      state.historyPages = [];
      state.rebase = 'resource_exhausted';
      this.canonicalReplay.invalidatePane(deviceId, paneId, 'resource_exhausted');
      return;
    }
    const pendingFrame = { ...frame, data: new Uint8Array(frame.data) };
    state.outputs.push(pendingFrame);
    state.outputBytes += pendingFrame.data.byteLength;
  }

  dispatchPaneScreenSnapshot(snapshot: GatewayPaneScreenSnapshot): void {
    const key = paneKey(snapshot.deviceId, snapshot.paneId);
    this.canonicalReplay.begin(snapshot);
    this.outputs.flush(key);
    const sink = this.sinks.get(key);
    if (sink?.onScreenSnapshot) {
      sink.onScreenSnapshot(snapshot);
      return;
    }
    const state = this.getPending(key);
    state.screen = snapshot;
    state.historyPages = [];
    state.rebase = null;
  }

  dispatchPaneHistoryPage(page: GatewayPaneHistoryPage): void {
    const key = paneKey(page.deviceId, page.paneId);
    const canonicalReplay = this.canonicalReplay.historyPage(page);
    if (canonicalReplay.stale) return;
    if (!canonicalReplay.valid) {
      this.dispatchPaneRebase(
        page.deviceId,
        page.paneId,
        canonicalReplay.reason ?? 'cache_evicted'
      );
      return;
    }
    this.outputs.flush(key);
    const sink = this.sinks.get(key);
    if (!sink?.onHistoryPage) {
      this.bufferPendingHistoryPage(key, page);
      return;
    }
    const result = sink.onHistoryPage(page);
    if (canonicalReplay.final && result !== 'deferred') {
      this.canonicalReplay.release(page.deviceId, page.paneId);
    }
    if (result === 'rewritten') this.replayFrames(key, canonicalReplay.frames);
  }

  private bufferPendingHistoryPage(key: string, page: GatewayPaneHistoryPage): void {
    const state = this.getPending(key);
    if (state.historyPages.length >= MAX_PENDING_HISTORY_PAGES) {
      state.historyPages = [];
      state.screen = null;
      state.rebase = 'resource_exhausted';
      this.canonicalReplay.invalidatePane(page.deviceId, page.paneId, 'resource_exhausted');
      return;
    }
    state.historyPages.push(page);
  }

  /**
   * 挂载前缓冲的页交给新 sink。快照以来的 live 帧由随后的 pending 输出回放补上，这里不回放；
   * 缓冲的最后一页若结束了分页（分页结束后的页不会入缓冲），除非落地被推迟，否则停止跟踪回放缓存。
   */
  private replayPendingHistory(
    deviceId: string,
    paneId: string,
    sink: PaneSink,
    pages: readonly GatewayPaneHistoryPage[]
  ): void {
    if (pages.length === 0) return;
    let result: PaneHistoryPageResult = 'noop';
    for (const page of pages) result = sink.onHistoryPage?.(page) ?? 'noop';
    if (result !== 'deferred') this.canonicalReplay.release(deviceId, paneId);
  }

  /**
   * 页到达之外的 history 落地：最后一页落在备用屏里被推迟，回到主屏后由 sink 补上。
   * 与页到达同一套回放——先冲掉在途字节，rewrite 重写终端后回放快照以来的 live 帧；
   * 回放缓存已失效时 rebase 重取首屏；没有可回放的缓存时不重写，免得抹掉 live 输出。
   */
  rewritePaneHistory(deviceId: string, paneId: string, rewrite: () => boolean): void {
    const deferred = this.canonicalReplay.deferred(deviceId, paneId);
    if (!deferred.valid) {
      this.dispatchPaneRebase(deviceId, paneId, deferred.reason ?? 'cache_evicted');
      return;
    }
    if (!deferred.tracked) return;
    const key = paneKey(deviceId, paneId);
    this.outputs.flush(key);
    if (!rewrite()) return;
    this.canonicalReplay.release(deviceId, paneId);
    this.replayFrames(key, deferred.frames);
  }

  private replayFrames(key: string, frames: readonly GatewayTerminalData[]): void {
    if (frames.length === 0) return;
    for (const frame of frames) this.outputs.push(key, frame);
    this.outputs.flush(key);
  }

  dispatchPaneRebase(deviceId: string, paneId: string, reason: GatewayRebaseReason): void {
    const key = paneKey(deviceId, paneId);
    this.canonicalReplay.clearPane(deviceId, paneId);
    this.outputs.flush(key);
    const sink = this.sinks.get(key);
    if (sink?.onRebase) {
      sink.onRebase(reason);
      return;
    }
    const state = this.getPending(key);
    state.screen = null;
    state.historyPages = [];
    state.outputs = [];
    state.outputBytes = 0;
    state.rebase = reason;
  }

  hasPaneSink(deviceId: string, paneId: string): boolean {
    return this.sinks.has(paneKey(deviceId, paneId));
  }

  // device 断开/切换时清理该 device 的所有 pending/gate（sink 由组件卸载自行注销）
  cleanupDevicePaneState(deviceId: string): void {
    const prefix = `${deviceId}:`;
    for (const key of this.pending.keys()) {
      if (key.startsWith(prefix)) {
        this.pending.delete(key);
      }
    }
    // 链路已断，在途字节是无主的流中片段：与 pending 缓冲同样直接丢弃，不再下发
    this.outputs.discardMatching((key) => key.startsWith(prefix));
    this.canonicalReplay.clearDevice(deviceId);
  }

  reset(): void {
    this.sinks.clear();
    this.pending.clear();
    this.outputs.discardAll();
    this.canonicalReplay.clear();
  }
}

// 默认实例与模块级代理（保持既有调用面不变）
const defaultRegistry = new PaneSinkRegistry();

export function registerPaneSink(deviceId: string, paneId: string, sink: PaneSink): () => void {
  return defaultRegistry.registerPaneSink(deviceId, paneId, sink);
}

export function dispatchPaneTerminalData(frame: GatewayTerminalData): void {
  defaultRegistry.dispatchPaneTerminalData(frame);
}

export function dispatchPaneScreenSnapshot(snapshot: GatewayPaneScreenSnapshot): void {
  defaultRegistry.dispatchPaneScreenSnapshot(snapshot);
}

export function dispatchPaneHistoryPage(page: GatewayPaneHistoryPage): void {
  defaultRegistry.dispatchPaneHistoryPage(page);
}

export function dispatchPaneRebase(
  deviceId: string,
  paneId: string,
  reason: GatewayRebaseReason
): void {
  defaultRegistry.dispatchPaneRebase(deviceId, paneId, reason);
}

export function rewritePaneHistory(deviceId: string, paneId: string, rewrite: () => boolean): void {
  defaultRegistry.rewritePaneHistory(deviceId, paneId, rewrite);
}

export function hasPaneSink(deviceId: string, paneId: string): boolean {
  return defaultRegistry.hasPaneSink(deviceId, paneId);
}

export function cleanupDevicePaneState(deviceId: string): void {
  defaultRegistry.cleanupDevicePaneState(deviceId);
}

// 仅测试用
export function resetPaneSinkRegistryForTest(): void {
  defaultRegistry.reset();
}
