import type {
  GatewayHistoryCursor,
  GatewayPaneHistoryPage,
  GatewayPaneScreenSnapshot,
  GatewayRebaseReason,
  GatewayTerminalData,
} from '@vibeterm/ws-client';
import {
  type HistoryPageValidation,
  type HistoryPageValidationContext,
  validateHistoryPage,
} from './terminal-history-validation';

type HistoryPageRejection = Extract<HistoryPageValidation, { ok: false }>;

// history 预算对齐终端真正能留住的量：终端按 useTerminalBootSurface 的 TERMINAL_SCROLLBACK
// 保留 10000 行回滚，再多缓存的分页只会被写进去后立刻被 ghostty 挤掉。
// 字节上限 = 10000 行 × 200 字节/行（80~200 列一行原始 VT 的保守估计，含 SGR），约 1.9 MiB；
// 分页上限 = ceil(10000 / 512)（gateway 单页最多 MAX_CAPTURE_LINES = 512 行）再留两页余量。
// 行数取满 10000 即视为取完，不再请求更旧的页。
const MAX_SURFACE_HISTORY_BYTES = 10_000 * 200;
const MAX_SURFACE_HISTORY_PAGES = 22;
const MAX_SURFACE_HISTORY_LINES = 10_000;

export interface TerminalSurfaceTarget {
  dispose(): void;
}

interface MouseMutableTarget {
  terminal?: {
    clearMouseTrackingModes?(): void;
    exportModeSnapshot?(): { altScreen1047: boolean; altScreen1049: boolean };
  };
}

function isAlternateScreen(target: TerminalSurfaceTarget): boolean {
  const modes = (
    target as TerminalSurfaceTarget & MouseMutableTarget
  ).terminal?.exportModeSnapshot?.();
  return Boolean(modes && (modes.altScreen1047 || modes.altScreen1049));
}

// 恢复期间终端状态不可信（DECRST 可能落在缺口里）：鼠标上报必须关掉，
// 否则悬停会向已退出 TUI 的 shell 注入 SGR 报告；新快照的模式位图随后重新决定。
function muteMouseReporting(target: TerminalSurfaceTarget): void {
  (target as TerminalSurfaceTarget & MouseMutableTarget).terminal?.clearMouseTrackingModes?.();
}

export type TerminalSurfaceRecoveryState = 'initializing' | 'live' | 'recovering' | 'disposed';

export interface TerminalSurfaceDiagnosticState {
  paneEpoch: Uint8Array | null;
  historyEpoch: Uint8Array | null;
  historyBeforeLine: number | null;
  recoveryState: TerminalSurfaceRecoveryState;
  recoveryReason: GatewayRebaseReason | null;
  historyBytes: number;
  historyBytesLimit: number;
  historyPages: number;
  historyPagesLimit: number;
}

export interface HistoryPageOutcome {
  /** 页已入账 */
  accepted: boolean;
  /** 页属于更早一次首屏的 history 会话（在途旧回包），已丢弃且不算一次分页到达 */
  stale: boolean;
  /** 本次调用重写了终端（reset 后重写快照 + history）：快照以来的 live 帧须回放 */
  rewritten: boolean;
}

export interface SnapshotWriteOptions {
  /** 本次重排由 history 分页触发：写完后把视口滚回重排前的「离底部行数」 */
  preserveViewport?: boolean;
}

export interface SnapshotCommitInfo {
  /** 本次重排是否真的改变了终端网格尺寸；未变时无须再跑一遍尺寸收敛 */
  gridResized: boolean;
  /** 待还原的「视口离底部行数」；null 表示无需还原，writeSnapshot 已经重绘过了 */
  viewportAnchor: number | null;
}

export interface TerminalSurfaceOptions<Target extends TerminalSurfaceTarget> {
  createTarget(): Promise<Target>;
  writeSnapshot(
    target: Target,
    snapshot: GatewayPaneScreenSnapshot,
    historyPages: readonly GatewayPaneHistoryPage[],
    options: SnapshotWriteOptions
  ): SnapshotCommitInfo;
  writeLive(target: Target, data: Uint8Array): void;
  activate(target: Target): void;
  onRecoveryRequired(reason: GatewayRebaseReason): void;
  onSnapshotApplied?(
    target: Target,
    snapshot: GatewayPaneScreenSnapshot | null,
    commit: SnapshotCommitInfo
  ): void;
  /** 还原视口锚点并完成这次重排唯一的一次重绘 */
  restoreViewport(target: Target, distance: number): void;
  /** 缺省用微任务：分发内的 live 回放写完之后、下一帧渲染之前 */
  scheduleViewportRestore?(restore: () => void): void;
  maxHistoryBytes?: number;
  maxHistoryPages?: number;
  maxHistoryLines?: number;
}

function copyHistoryCursor(cursor: GatewayHistoryCursor | null): GatewayHistoryCursor | null {
  return cursor
    ? {
        paneEpoch: new Uint8Array(cursor.paneEpoch),
        historyEpoch: new Uint8Array(cursor.historyEpoch),
        beforeLine: cursor.beforeLine,
      }
    : null;
}

function copySnapshot(snapshot: GatewayPaneScreenSnapshot): GatewayPaneScreenSnapshot {
  return {
    ...snapshot,
    requestId: snapshot.requestId ? new Uint8Array(snapshot.requestId) : undefined,
    paneEpoch: new Uint8Array(snapshot.paneEpoch),
    data: new Uint8Array(snapshot.data),
    historyCursor: copyHistoryCursor(snapshot.historyCursor),
  };
}

function copyHistoryPage(page: GatewayPaneHistoryPage): GatewayPaneHistoryPage {
  return {
    ...page,
    requestId: page.requestId ? new Uint8Array(page.requestId) : undefined,
    paneEpoch: new Uint8Array(page.paneEpoch),
    historyEpoch: new Uint8Array(page.historyEpoch),
    data: new Uint8Array(page.data),
    nextCursor: copyHistoryCursor(page.nextCursor),
  };
}

// gateway 的分页自新到旧回溯，新页恒排在已有页之前；这里按 lineStart 升序插入，
// 行号相同时保留先到者在前，与此前 push + 稳定排序的结果完全一致。
function insertHistoryPage(pages: GatewayPaneHistoryPage[], page: GatewayPaneHistoryPage): void {
  const index = pages.findIndex((existing) => existing.lineStart > page.lineStart);
  if (index < 0) {
    pages.push(page);
    return;
  }
  pages.splice(index, 0, page);
}

/**
 * 单终端渲染面：字节直通，不做 seq/epoch 判定，也不缓存 live 用于重建。
 *
 * 缺口只认链路上报的 rebase —— 服务端（gateway/relay/companion）已经在做这件事，
 * 渲染层再判定一遍的唯一效果是：快照尚未落地时 visibleCursor 为空，
 * 于是所有 live 被静默丢弃，终端一片空白。
 *
 * 重取首屏时直接在当前终端上重写，用户可见一次闪屏（已拍板接受），
 * 换掉原先的离屏双缓冲与客户端 replay ring。
 */
export class TerminalSurface<Target extends TerminalSurfaceTarget> {
  private readonly maxHistoryBytes: number;
  private readonly maxHistoryPages: number;
  private readonly maxHistoryLines: number;
  private target: Target | null = null;
  private latestSnapshot: GatewayPaneScreenSnapshot | null = null;
  private historyPages: GatewayPaneHistoryPage[] = [];
  private historyBytes = 0;
  private historyLines = 0;
  private nextHistoryCursor: GatewayHistoryCursor | null = null;
  private historyFlushPending = false;
  private pendingViewportAnchor: number | null = null;
  private recoveryRequested = false;
  private recoveryReason: GatewayRebaseReason | null = null;
  private disposed = false;

  constructor(private readonly options: TerminalSurfaceOptions<Target>) {
    this.maxHistoryBytes = options.maxHistoryBytes ?? MAX_SURFACE_HISTORY_BYTES;
    this.maxHistoryPages = options.maxHistoryPages ?? MAX_SURFACE_HISTORY_PAGES;
    this.maxHistoryLines = options.maxHistoryLines ?? MAX_SURFACE_HISTORY_LINES;
  }

  async initialize(): Promise<Target> {
    if (this.disposed) throw new Error('terminal surface disposed');
    if (this.target) return this.target;
    const target = await this.options.createTarget();
    if (this.disposed) {
      target.dispose();
      throw new Error('terminal surface disposed');
    }
    this.target = target;
    this.options.activate(target);
    this.options.onSnapshotApplied?.(target, null, { gridResized: false, viewportAnchor: null });
    return target;
  }

  canForwardInput(): boolean {
    return !this.disposed && !this.recoveryRequested && this.target !== null;
  }

  getVisibleTarget(): Target | null {
    return this.target;
  }

  getNextHistoryCursor(): GatewayHistoryCursor | null {
    return copyHistoryCursor(this.nextHistoryCursor);
  }

  getDiagnosticState(): TerminalSurfaceDiagnosticState {
    return {
      paneEpoch: this.latestSnapshot ? new Uint8Array(this.latestSnapshot.paneEpoch) : null,
      historyEpoch: this.nextHistoryCursor
        ? new Uint8Array(this.nextHistoryCursor.historyEpoch)
        : null,
      historyBeforeLine: this.nextHistoryCursor?.beforeLine ?? null,
      recoveryState: this.disposed
        ? 'disposed'
        : this.recoveryRequested
          ? 'recovering'
          : this.target
            ? 'live'
            : 'initializing',
      recoveryReason: this.recoveryReason,
      historyBytes: this.historyBytes,
      historyBytesLimit: this.maxHistoryBytes,
      historyPages: this.historyPages.length,
      historyPagesLimit: this.maxHistoryPages,
    };
  }

  write(frame: GatewayTerminalData): void {
    if (this.disposed || !this.target) return;
    this.options.writeLive(this.target, frame.data);
    if (this.recoveryRequested) muteMouseReporting(this.target);
  }

  replace(snapshot: GatewayPaneScreenSnapshot): void {
    if (this.disposed || !this.target) return;
    const owned = copySnapshot(snapshot);
    this.latestSnapshot = owned;
    this.historyPages = [];
    this.historyBytes = 0;
    this.historyLines = 0;
    this.nextHistoryCursor = copyHistoryCursor(owned.historyCursor);
    this.historyFlushPending = false;
    // 换了一屏内容，攒着的锚点作废
    this.pendingViewportAnchor = null;
    this.recoveryRequested = false;
    this.recoveryReason = null;
    const commit = this.options.writeSnapshot(this.target, owned, [], {
      preserveViewport: false,
    });
    this.options.onSnapshotApplied?.(this.target, owned, commit);
  }

  applyHistoryPage(page: GatewayPaneHistoryPage): HistoryPageOutcome {
    const context = this.historyValidationContext();
    if (!context) return { accepted: false, stale: false, rewritten: false };
    const verdict = validateHistoryPage(page, context);
    if (!verdict.ok) {
      if (verdict.action === 'ignore') return { accepted: false, stale: true, rewritten: false };
      return { accepted: false, stale: false, rewritten: this.rejectHistoryPage(verdict) };
    }
    return { accepted: true, stale: false, rewritten: this.commitHistoryPage(page) };
  }

  /** 终端当前是否在备用屏（读终端自己的模式位，不依赖快照时刻的位图） */
  isAlternateScreen(): boolean {
    return this.target !== null && isAlternateScreen(this.target);
  }

  /** 有已收到、尚未落地的 history 页（落地前 live 字节直接写在当前终端上） */
  hasPendingHistory(): boolean {
    return this.historyFlushPending;
  }

  /** 分页已结束、最后一次落地因备用屏推迟：回到主屏后要补上（见 PaneSinkRegistry.rewritePaneHistory） */
  hasDeferredHistory(): boolean {
    return this.historyFlushPending && this.nextHistoryCursor === null;
  }

  /** 把已收到的 history 页落地：一次整屏重排；返回是否真的重写了终端 */
  flushPendingHistory(): boolean {
    return this.flushHistory();
  }

  rebase(reason: GatewayRebaseReason): void {
    if (this.disposed) return;
    this.requestRecovery(reason);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.historyFlushPending = false;
    this.pendingViewportAnchor = null;
    this.target?.dispose();
    this.target = null;
    this.latestSnapshot = null;
    this.historyPages = [];
    this.historyBytes = 0;
    this.historyLines = 0;
  }

  private historyValidationContext(): HistoryPageValidationContext | null {
    if (this.disposed || !this.target || !this.latestSnapshot || !this.nextHistoryCursor) {
      return null;
    }
    return {
      snapshot: this.latestSnapshot,
      cursor: this.nextHistoryCursor,
      pageCount: this.historyPages.length,
      historyBytes: this.historyBytes,
      maxHistoryPages: this.maxHistoryPages,
      maxHistoryBytes: this.maxHistoryBytes,
    };
  }

  private rejectHistoryPage(verdict: Exclude<HistoryPageRejection, { action: 'ignore' }>): boolean {
    if (verdict.action === 'recover') {
      this.requestRecovery('cache_evicted');
      return false;
    }
    this.nextHistoryCursor = null;
    // 预算耗尽，不会再有页进来：把攒着的页立刻落地
    return this.flushHistory();
  }

  private commitHistoryPage(page: GatewayPaneHistoryPage): boolean {
    if (!this.target || !this.latestSnapshot) return false;
    const owned = copyHistoryPage(page);
    insertHistoryPage(this.historyPages, owned);
    this.historyBytes += owned.data.byteLength;
    this.historyLines += Math.max(0, owned.lineEnd - owned.lineStart);
    this.nextHistoryCursor =
      this.historyLines >= this.maxHistoryLines ? null : copyHistoryCursor(owned.nextCursor);
    this.historyFlushPending = true;
    // 页只累积、不逐页重排；取满（或到预算上限）时落地唯一的一次
    return this.nextHistoryCursor ? false : this.flushHistory();
  }

  private flushHistory(): boolean {
    if (!this.historyFlushPending) return false;
    const target = this.target;
    const snapshot = this.latestSnapshot;
    if (!target || !snapshot) return false;
    // 备用屏里重排会 reset 整个 TUI（整屏闪一下）；页留着，等回到主屏后的下一次落地
    if (isAlternateScreen(target)) return false;
    this.historyFlushPending = false;
    const commit = this.options.writeSnapshot(target, snapshot, this.historyPages, {
      preserveViewport: true,
    });
    this.scheduleViewportRestore(target, commit.viewportAnchor);
    this.options.onSnapshotApplied?.(target, snapshot, commit);
    return true;
  }

  /**
   * 视口锚点的还原要等本轮分发结束：注册表拿到 history 页后先调 onHistoryPage（触发重排），
   * 紧接着才把快照之后攒下的 live 帧回放进来；在回放之前还原，视口会整整偏高这些 live 行。
   * 微任务落在整轮同步分发之后、下一帧渲染之前，因此仍然只绘一次。
   * 同一轮里若又发生一次重排，那次重排的起点已经在底部（锚点为 0），保留最先测到的锚点。
   */
  private scheduleViewportRestore(target: Target, anchor: number | null): void {
    if (anchor === null || this.pendingViewportAnchor !== null) return;
    this.pendingViewportAnchor = anchor;
    const run = () => {
      const distance = this.pendingViewportAnchor;
      this.pendingViewportAnchor = null;
      if (distance === null || this.disposed || this.target !== target) return;
      this.options.restoreViewport(target, distance);
    };
    if (this.options.scheduleViewportRestore) {
      this.options.scheduleViewportRestore(run);
      return;
    }
    queueMicrotask(run);
  }

  private requestRecovery(reason: GatewayRebaseReason): void {
    const changed = this.recoveryReason !== reason;
    this.recoveryReason = reason;
    // 当前快照已不可信：不再分页、不再落地旧快照的 history（那次重排会 reset 终端，
    // 连带清掉输出 sink 的溢出标记，让新快照到达前的缺口后字节重新写进终端）
    this.nextHistoryCursor = null;
    this.historyFlushPending = false;
    this.pendingViewportAnchor = null;
    if (this.target) muteMouseReporting(this.target);
    // 同一 reason 的恢复请求在途时抑制重复请求，避免请求风暴；但 reason 变化必须继续上报：
    // 首屏一直取不回来时，重试耗尽后的 resource_exhausted 正是靠这条路径把失败态交给渲染层，
    // 被吞掉就只能永远停在 Loading。
    if (this.recoveryRequested && !changed) return;
    this.recoveryRequested = true;
    this.options.onRecoveryRequired(reason);
  }
}
