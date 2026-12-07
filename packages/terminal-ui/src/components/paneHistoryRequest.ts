const MIN_HISTORY_DEADLINE_MS = 15_000;
const MAX_HISTORY_DEADLINE_MS = 60_000;
const HISTORY_DEADLINE_LATENCY_FACTOR = 8;
const IDLE_CALLBACK_TIMEOUT_MS = 3_000;
const IDLE_FALLBACK_DELAY_MS = 200;
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;
const MAX_RETRIES = 5;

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
  return (
    typeof window.requestIdleCallback === 'function' &&
    typeof window.cancelIdleCallback === 'function'
  );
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
  /** 把已到齐的页落地（一次重排）；返回是否真的重写了终端 */
  flushPending(): boolean;
  /** 回到主屏后补上在备用屏里推迟的最后一次落地（重写后须回放快照以来的 live 帧） */
  applyDeferred(): void;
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
 * 备用屏（Claude Code / codex 等 TUI）里不取，等 pane 回到主屏再接着取。已在途的最后一页
 * 若落在备用屏里，surface 推迟落地（整屏重排会让 TUI 闪一下）；回到主屏后经 applyDeferred
 * 补上，由注册表在重写后回放快照以来的 live 帧。
 *
 * 在途请求超时（回包丢失）按指数退避用同一游标重发，最多 MAX_RETRIES 次；迟到的原回包
 * 与重发的回包重复时，按已消费的行区间当作旧回包丢弃。
 */
export class HistoryBackfillController<Cursor> {
  private idleId: number | null = null;
  private deadlineTimer: number | null = null;
  private retries = 0;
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
    if (this.disposed || this.inFlight || this.idleId !== null || this.deadlineTimer !== null)
      return;
    this.idleId = this.timers.requestIdle(() => {
      this.idleId = null;
      this.requestNext();
    });
  }

  /**
   * 新一屏快照落地（首屏 / 重连 / rebase）：旧的分页进度作废，重新来过。
   * 在途请求属于旧快照的 history 会话，回包会按 historyEpoch 当作旧回包丢弃、不会再走
   * handlePageArrived，所以在途标记必须在这里清掉，否则这个 pane 的回填就此卡死。
   */
  handleSnapshot(): void {
    this.clearDeadline();
    this.inFlight = false;
    this.retries = 0;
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

  /** 返回这次到达是否触发了一次落地（终端被重写） */
  handlePageArrived(): boolean {
    this.clearDeadline();
    this.inFlight = false;
    this.retries = 0;
    let flushed = false;
    if (!this.partialFlushed && this.deps.isScrolledUp()) {
      this.partialFlushed = true;
      flushed = this.deps.flushPending();
    }
    this.requestNext();
    return flushed;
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
    this.deps.applyDeferred();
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
      this.retryLater();
    }, this.deps.deadlineMs());
  }

  // 退避计时与放弃时限共用一个计时器槽：页到达 / 新快照 / dispose 清掉的是同一个
  private retryLater(): void {
    if (this.retries >= MAX_RETRIES) {
      this.retries = 0;
      return;
    }
    const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** this.retries);
    this.retries += 1;
    this.deadlineTimer = this.timers.setTimeout(() => {
      this.deadlineTimer = null;
      this.requestNext();
    }, delay);
  }

  private clearDeadline(): void {
    if (this.deadlineTimer === null) return;
    this.timers.clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
  }
}
