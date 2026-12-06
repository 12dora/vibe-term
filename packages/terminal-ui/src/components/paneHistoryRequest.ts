const MIN_HISTORY_DEADLINE_MS = 15_000;
const MAX_HISTORY_DEADLINE_MS = 60_000;
const HISTORY_DEADLINE_LATENCY_FACTOR = 8;
const IDLE_CALLBACK_TIMEOUT_MS = 3_000;
const IDLE_FALLBACK_DELAY_MS = 200;

/** 在途请求的放弃时限：按链路 RTT 放大，夹在 15s~60s 之间 */
export function historyRequestDeadlineMs(latencyMs: number | null | undefined): number {
  return Math.min(
    MAX_HISTORY_DEADLINE_MS,
    Math.max(MIN_HISTORY_DEADLINE_MS, (latencyMs ?? 0) * HISTORY_DEADLINE_LATENCY_FACTOR)
  );
}

export interface HistoryBackfillTimers {
  setTimeout: (handler: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
  requestIdle: (handler: () => void) => number;
  cancelIdle: (id: number) => void;
}

function hasIdleCallback(): boolean {
  return typeof window.requestIdleCallback === 'function';
}

export const browserHistoryBackfillTimers: HistoryBackfillTimers = {
  setTimeout: (handler, ms) => window.setTimeout(handler, ms),
  clearTimeout: (id) => {
    window.clearTimeout(id);
  },
  requestIdle: (handler) =>
    hasIdleCallback()
      ? window.requestIdleCallback(handler, { timeout: IDLE_CALLBACK_TIMEOUT_MS })
      : window.setTimeout(handler, IDLE_FALLBACK_DELAY_MS),
  cancelIdle: (id) => {
    if (hasIdleCallback()) window.cancelIdleCallback(id);
    else window.clearTimeout(id);
  },
};

export interface HistoryBackfillDeps<Cursor> {
  /**
   * pane 当前是否可见（渲染未挂起）。保活池里的隐藏 pane 不在后台取：
   * 用户看不见的地方没必要耗流量，重新可见时由 schedule() 接着取。
   */
  isVisible(): boolean;
  /** 下一页的游标；null 表示没有更旧的历史，或已到预算上限 */
  getCursor(): Cursor | null;
  /** pane 是否在备用屏（TUI）：备用屏里不取，等它退出后接着取 */
  isAltScreen(): boolean;
  /** 用户此刻是否已经把视口滚离底部 */
  isScrolledUp(): boolean;
  /** 把已到齐的页落地（一次重排） */
  flushPending(): void;
  request(cursor: Cursor): void;
  deadlineMs(): number;
  timers?: HistoryBackfillTimers;
}

/**
 * 首屏落地且浏览器空闲后，自新到旧把 history 一次取满（预算由 TerminalSurface 管）。
 *
 * 下一页的游标要等上一页到达后才已知，所以「连发」就是每页一到立刻续发下一页，
 * 页只在 surface 里累积，不重排；全部到齐（游标为空）时 surface 自己做唯一一次重排。
 * 唯一的例外：取的过程中用户已经向上滚动，则在那一页到达时先落地已到齐的部分一次
 * （此后到达的页继续累积，等取满再落地一次）。
 *
 * 备用屏（Claude Code / codex 等 TUI）里不取：整屏重排会让 TUI 闪一下，而落地之后
 * 注册表要回放快照以来的 live 帧，只有在页到达的那一刻才有这个回放，所以不能「先取好、
 * 退出后再落地」，只能等 pane 回到主屏再接着取。
 */
export class HistoryBackfillController<Cursor> {
  private idleId: number | null = null;
  private deadlineTimer: number | null = null;
  private inFlight = false;
  private partialFlushed = false;
  private waitingForMainScreen = false;
  private disposed = false;
  private readonly timers: HistoryBackfillTimers;

  constructor(private readonly deps: HistoryBackfillDeps<Cursor>) {
    this.timers = deps.timers ?? browserHistoryBackfillTimers;
  }

  /** 空闲时开始（或接着）取；已在排队或在途时什么都不做 */
  schedule(): void {
    if (this.disposed || this.inFlight || this.idleId !== null) return;
    this.idleId = this.timers.requestIdle(() => {
      this.idleId = null;
      this.requestNext();
    });
  }

  /** 新一屏快照落地：旧的分页进度作废，重新来过 */
  handleSnapshot(): void {
    this.partialFlushed = false;
    this.waitingForMainScreen = false;
    this.schedule();
  }

  /** 每次 live 输出后调用：仅在等备用屏退出时才查模式位，退出即接着取 */
  handleOutput(): void {
    if (!this.waitingForMainScreen || this.deps.isAltScreen()) return;
    this.waitingForMainScreen = false;
    this.schedule();
  }

  handlePageArrived(): void {
    this.clearDeadline();
    this.inFlight = false;
    if (!this.partialFlushed && this.deps.isScrolledUp()) {
      this.partialFlushed = true;
      this.deps.flushPending();
    }
    this.requestNext();
  }

  dispose(): void {
    this.disposed = true;
    this.clearDeadline();
    this.inFlight = false;
    if (this.idleId === null) return;
    this.timers.cancelIdle(this.idleId);
    this.idleId = null;
  }

  private requestNext(): void {
    if (this.disposed || this.inFlight || !this.deps.isVisible()) return;
    if (this.deps.isAltScreen()) {
      this.waitingForMainScreen = true;
      return;
    }
    const cursor = this.deps.getCursor();
    if (!cursor) return;
    this.inFlight = true;
    this.deps.request(cursor);
    this.armDeadline();
  }

  private armDeadline(): void {
    this.clearDeadline();
    this.deadlineTimer = this.timers.setTimeout(() => {
      this.deadlineTimer = null;
      this.inFlight = false;
    }, this.deps.deadlineMs());
  }

  private clearDeadline(): void {
    if (this.deadlineTimer === null) return;
    this.timers.clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
  }
}
