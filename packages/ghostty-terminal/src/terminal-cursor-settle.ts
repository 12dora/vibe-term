// 输出静默达到此值即认为应用这一帧已写完，光标当帧落笔。一次重绘拆成的多个分片（websocket /
// tmux %output）通常在几毫秒内相继到达，而 rAF 相对到达时刻的相位是随机的：阈值必须盖住分片
// 间隔，否则落在两片之间的那次 rAF 会把笔尖当落点。未达阈值的帧由下一帧（无新输出时）补落笔，
// 交互回显最多晚一帧。
const CURSOR_QUIET_MS = 8;
// 光标落定的兜底上限：应用持续不停地写（流永不静默）时，最多把光标压这么久就按当刻状态落笔。
const CURSOR_SETTLE_MAX_MS = 250;

export type CursorSettleHost = {
  isSuspended(): boolean;
  commitCursor(): void;
};

// 光标落定判定：应用输出触发的帧可能落在整屏重绘中途，此时光标不落笔，挂起到下一帧。
// 自上一帧渲染以来是否有应用输出写入（pendingOutput）只服务光标；行模型是否被改写由协调器
// 自己的 rowsPendingOutput 持有，二者语义不同、不能合并。
export class CursorSettleGate {
  private pendingOutput = false;
  private frameEnded = false;
  private lastOutputAtMs = Number.NEGATIVE_INFINITY;
  private settleFrame: number | null = null;
  private deferredSince: number | null = null;

  constructor(private readonly host: CursorSettleHost) {}

  get lastOutputAt(): number {
    return this.lastOutputAtMs;
  }

  get hasPendingOutput(): boolean {
    return this.pendingOutput;
  }

  // frameEnded：这批输出以 ESU（DECRST 2026）收尾，应用这一帧已经写完。
  noteOutput(frameEnded: boolean): void {
    this.pendingOutput = true;
    this.frameEnded = frameEnded;
    this.lastOutputAtMs = performance.now();
  }

  // 显式的「立刻把真实状态画出来」请求：光标也必须按当刻状态落笔，不能继续挂起。
  releasePending(): void {
    this.pendingOutput = false;
  }

  // 这一帧的光标状态是否可信：非输出触发的帧（主题/尺寸/滚动/强制全画）恒可信；
  // 输出触发的帧在输出以 ESU 收尾或已静默 CURSOR_QUIET_MS 时当帧可信，
  // 否则挂起到下一帧，被压过头（CURSOR_SETTLE_MAX_MS）时兜底放行。
  consume(): boolean {
    const fromOutput = this.pendingOutput;
    this.pendingOutput = false;
    if (
      !fromOutput ||
      this.frameEnded ||
      performance.now() - this.lastOutputAtMs >= CURSOR_QUIET_MS
    ) {
      this.deferredSince = null;
      return true;
    }

    const now = performance.now();
    if (this.deferredSince === null) {
      this.deferredSince = now;
      return false;
    }

    if (now - this.deferredSince < CURSOR_SETTLE_MAX_MS) {
      return false;
    }

    this.deferredSince = null;
    return true;
  }

  // 下一帧若仍无新输出，说明应用这一帧写完了，把挂起的光标状态落笔；
  // 有新输出则什么都不做——那次 write 已经排了新的渲染帧，落定判定重新来过。
  scheduleSettle(): void {
    if (this.host.isSuspended() || this.settleFrame !== null) {
      return;
    }

    this.settleFrame = requestAnimationFrame(() => {
      this.settleFrame = null;
      if (this.pendingOutput) {
        return;
      }

      this.deferredSince = null;
      this.host.commitCursor();
    });
  }

  cancel(): void {
    if (this.settleFrame === null) {
      return;
    }

    cancelAnimationFrame(this.settleFrame);
    this.settleFrame = null;
  }
}
