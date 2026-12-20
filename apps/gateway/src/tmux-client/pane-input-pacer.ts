import { isQueueFullError } from './input-command-window';
import { InputSubmission } from './input-submission';
import { MouseReportingScanner } from './mouse-reporting-scanner';
import type { MouseSequence } from './mouse-sequence';
import {
  PaneMouseGate,
  type PaneMouseLane,
  type PaneMouseQuery,
  mouseLaneFields,
} from './pane-mouse-gate';

export interface InputLaneClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(timer: unknown): void;
}

const systemClock: InputLaneClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

interface InputEntry {
  bytes: Uint8Array;
  enqueuedAt: number;
  mouse: MouseSequence | null;
  generation: number;
  submission: InputSubmission;
  resolve(): void;
  reject(error: unknown): void;
}

interface PaneLane extends PaneMouseLane {
  /** 键盘/粘贴道：不受鼠标节拍限制，只在没有进行中的鼠标写入时抢在排队的鼠标条目之前写出 */
  pending: InputEntry[];
  /** 鼠标道：逐条按回执（及可选输出门控）节拍写出，条目不截断、不重排 */
  mousePending: InputEntry[];
  active: InputEntry | null;
  inFlight: Set<InputEntry>;
  lastMotion: InputEntry | null;
  generation: number;
  reporting: MouseReportingScanner;
  responseMs: number;
  /** 队列有积压时相邻两条鼠标写入的间隔（应用每行的真实消化周期），决定待写预算 */
  cadenceMs: number;
  lastMouseWriteAt: number | null;
  writtenAt: number | null;
  outputSeen: boolean;
  frameComplete: boolean;
  lastOutputAt: number;
  fallbackMs: number;
  timer: unknown;
  timerAt: number | null;
  dropped: number;
  lastDropLogAt: number;
}

/** 回执后至少隔这么久才写下一条鼠标序列（应用不用 DEC 2026 时） */
const MIN_SPACING_MS = 8;
/** 输出静默这么久才认为应用已消费上一条（应用不用 DEC 2026 时） */
const OUTPUT_QUIET_MS = 3;
/** 应用用 DEC 2026 包住每帧时，看到帧结束就是「已回到读循环」的确定信号，只留最小间隔 */
const FRAME_END_SPACING_MS = 1;
/**
 * 待写队列的时间预算：按应用消化节拍折算，超过这么多毫秒才能排完的滚轮事件丢掉最新的。
 * 原生终端 + 只认单序列的 TUI 等价于「几乎不排队」：画面跟手、手指停即停；预算取小才有同样手感。
 */
const PENDING_BUDGET_MS = 120;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export interface PaneInputPacerOptions {
  /**
   * 输出门控：下一条鼠标序列要等应用对上一条产生输出（或 2026 帧结束 / 回退超时），并按
   * 应用消化节拍限制待写预算。默认关闭——只按 tmux 回执串行（与 2.0.3 一致），实测应用
   * 能一次消化小块多事件，逐帧等待反而让快速滚动慢一拍。
   */
  outputGate?: boolean;
  codexHeader?: (paneId: string, bytes: Uint8Array, column: number) => Promise<Uint8Array | null>;
  /** 丢弃 pane 未请求的鼠标上报时的调试日志（每 pane 每分钟至多一条） */
  debug?: (message: string) => void;
}

export class PaneInputPacer {
  private readonly panes = new Map<string, PaneLane>();
  private readonly outputGate: boolean;
  private disposed = false;
  private transportReady = true;
  private generation = 0;
  private readonly mouseGate: PaneMouseGate;

  constructor(
    private readonly write: (
      paneId: string,
      bytes: Uint8Array,
      onAck: () => void,
      submission: InputSubmission
    ) => void | Promise<void>,
    private readonly clock: InputLaneClock = systemClock,
    private readonly warn: (message: string) => void = console.warn,
    private readonly onError: (error: unknown) => void = (error) =>
      console.error('[tmux][input-lane] write failed:', error),
    private readonly options: PaneInputPacerOptions = {}
  ) {
    this.outputGate = options.outputGate ?? false;
    const debug = options.debug ?? ((message: string) => console.debug(message));
    this.mouseGate = new PaneMouseGate({
      now: () => this.clock.now(),
      debug,
      isLive: (paneId, lane) => this.isCurrent(paneId, lane as PaneLane),
      onDisabled: (paneId, lane) => {
        this.discardMouse(lane as PaneLane);
        this.pump(paneId, lane as PaneLane);
      },
    });
  }

  /** pane 未请求而被丢弃的鼠标上报总数（mouse_reports_dropped） */
  get mouseReportsDropped(): number {
    return this.mouseGate.mouseReportsDropped;
  }

  /** 注入按 tmux 标志校准鼠标状态的查询；未注入时状态未知的上报全部放行 */
  setMouseQuery(query: PaneMouseQuery | null): void {
    this.mouseGate.setQuery(query);
  }

  refreshMouseState(paneId: string): void {
    if (this.disposed || !this.transportReady) return;
    this.mouseGate.refresh(paneId, this.getLane(paneId));
  }

  noteCurrentCommand(paneId: string, command: string): void {
    const lane = this.panes.get(paneId);
    if (lane && this.isCurrent(paneId, lane)) this.mouseGate.noteCommand(paneId, lane, command);
  }

  sendInputBytes(paneId: string, bytes: Uint8Array): Promise<void> {
    if (this.disposed || !this.transportReady) {
      const rejected = Promise.reject<void>(new Error('tmux input transport unavailable'));
      void rejected.catch(() => {});
      return rejected;
    }
    const lane = this.getLane(paneId);
    const sequences = this.mouseGate.prepare(paneId, lane, bytes);
    if (sequences?.length === 0) return Promise.resolve();
    const completions = (sequences ?? [null]).map(
      (mouse) =>
        new Promise<void>((resolve, reject) => {
          const entry = {
            bytes: mouse?.bytes ?? bytes.slice(),
            enqueuedAt: this.clock.now(),
            mouse,
            generation: this.generation,
            submission: this.submissionFor(paneId, lane, mouse),
            resolve,
            reject,
          };
          this.enqueue(paneId, lane, entry);
        })
    );
    const result = Promise.all(completions).then(() => undefined);
    void result.catch(() => {});
    return result;
  }

  onOutput(paneId: string, bytes: Uint8Array): void {
    if (this.disposed || !this.transportReady || bytes.byteLength === 0) return;
    const lane = this.getLane(paneId);
    const reportingReset = lane.reporting.push(bytes);
    // 无论走哪条分支都要消费帧结束标记，否则会留到下一批输入误放行
    const frameEnd = lane.reporting.takeFrameEnd();
    if (reportingReset) {
      this.discardMouse(lane);
      this.pump(paneId, lane);
      return;
    }
    if (lane.active?.mouse || lane.writtenAt === null) return;
    // 一帧输出可能拆成多段 %output 到达：把「静默 OUTPUT_QUIET_MS」当作应用已消费上一条的
    // 依据，否则上一帧的尾段会被当成本条的响应，下一条提前落进 pty 与本条合并读取。
    // 应用以 DEC 2026 包帧时，帧结束序列本身就是确定信号，不必再等静默。
    const now = this.clock.now();
    lane.lastOutputAt = now;
    if (frameEnd) lane.frameComplete = true;
    if (!lane.outputSeen) {
      lane.outputSeen = true;
      const sample = Math.max(1, now - lane.writtenAt);
      lane.responseMs += 0.25 * (sample - lane.responseMs);
    }
    this.pump(paneId, lane);
  }

  invalidateTransport(): void {
    this.transportReady = false;
    this.generation += 1;
    this.clear();
  }

  readyTransport(): void {
    this.transportReady = true;
  }

  dropPane(paneId: string): void {
    const lane = this.panes.get(paneId);
    if (!lane) return;
    this.clearTimer(lane);
    this.panes.delete(paneId);
    const error = new Error('tmux input lane cancelled');
    for (const entry of lane.inFlight) {
      entry.submission.cancelQueued();
      entry.reject(error);
    }
    for (const entry of lane.pending) entry.reject(error);
    for (const entry of lane.mousePending) entry.reject(error);
  }

  retainPanes(keep: (paneId: string) => boolean): void {
    for (const paneId of this.panes.keys()) {
      if (!keep(paneId)) this.dropPane(paneId);
    }
  }

  clear(): void {
    for (const paneId of this.panes.keys()) this.dropPane(paneId);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private getLane(paneId: string): PaneLane {
    let lane = this.panes.get(paneId);
    if (!lane) {
      lane = {
        pending: [],
        mousePending: [],
        active: null,
        inFlight: new Set(),
        lastMotion: null,
        generation: this.generation,
        reporting: new MouseReportingScanner(),
        responseMs: 15,
        cadenceMs: 16,
        lastMouseWriteAt: null,
        writtenAt: null,
        outputSeen: false,
        frameComplete: false,
        lastOutputAt: 0,
        fallbackMs: 60,
        timer: null,
        timerAt: null,
        dropped: 0,
        lastDropLogAt: Number.NEGATIVE_INFINITY,
        ...mouseLaneFields(),
      };
      this.panes.set(paneId, lane);
    }
    return lane;
  }

  /**
   * 连续的键盘/粘贴输入共用一个提交对象，命令窗口才能把仍在等待的 send-keys 合并；
   * 鼠标输入保留逐条提交对象，丢弃时只撤销对应那一条。
   */
  private submissionFor(
    paneId: string,
    lane: PaneLane,
    mouse: MouseSequence | null
  ): InputSubmission {
    if (!mouse) {
      const tail = lane.pending.at(-1) ?? [...lane.inFlight].filter((item) => !item.mouse).at(-1);
      if (tail?.submission.isValid()) return tail.submission;
    }
    return new InputSubmission(() => this.isCurrent(paneId, lane));
  }

  private enqueue(paneId: string, lane: PaneLane, entry: InputEntry): void {
    if (!this.isCurrent(paneId, lane)) {
      entry.reject(new Error('tmux input transport changed'));
      return;
    }
    if (!entry.mouse) {
      lane.pending.push(entry);
      this.pump(paneId, lane);
      return;
    }
    this.enqueueMouse(paneId, lane, entry, entry.mouse);
  }

  private enqueueMouse(
    paneId: string,
    lane: PaneLane,
    entry: InputEntry,
    mouse: MouseSequence
  ): void {
    if (mouse.kind === 'hover') this.dropPendingHover(lane);
    const previous = lane.mousePending.at(-1);
    const motion = mouse.motionKey;
    if (motion && previous === lane.lastMotion && previous?.mouse?.motionKey === motion) {
      lane.mousePending.pop();
      previous.resolve();
    }
    const kind = motion ? 'motionKey' : 'droppable';
    const count = lane.mousePending.filter((pending) => pending.mouse?.[kind]).length;
    const maxPending = clamp(Math.round(PENDING_BUDGET_MS / lane.cadenceMs), 2, 64);
    // 不开输出门控时滚轮从不丢（与 2.0.3 一致），移动事件仍按预算封顶
    if ((motion || (this.outputGate && mouse.droppable)) && count >= maxPending) {
      lane.lastMotion = null;
      this.noteDrop(paneId, lane);
      entry.resolve();
      return;
    }
    lane.lastMotion = motion ? entry : null;
    lane.mousePending.push(entry);
    this.pump(paneId, lane);
  }

  /** 积压时无按键移动只保留最新一条：只描述指针位置，旧的没有意义 */
  private dropPendingHover(lane: PaneLane): void {
    if (!lane.mousePending.some((pending) => pending.mouse?.kind === 'hover')) return;
    lane.mousePending = lane.mousePending.filter((pending) => {
      if (pending.mouse?.kind !== 'hover') return true;
      if (pending === lane.lastMotion) lane.lastMotion = null;
      pending.resolve();
      return false;
    });
  }

  private discardMouse(lane: PaneLane): void {
    this.clearTimer(lane);
    lane.lastMotion = null;
    const active = lane.active;
    if (active?.submission.cancel()) {
      lane.active = null;
      lane.inFlight.delete(active);
      active.resolve();
    }
    for (const entry of lane.mousePending.splice(0)) entry.resolve();
    lane.writtenAt = null;
    lane.outputSeen = false;
    lane.frameComplete = false;
  }

  private pump(paneId: string, lane: PaneLane): void {
    while (!lane.active && this.isCurrent(paneId, lane)) {
      const started =
        lane.pending.length > 0
          ? this.startKeyboard(paneId, lane)
          : lane.mousePending.length > 0 && this.startMouse(paneId, lane);
      if (!started) return;
    }
  }

  private startKeyboard(paneId: string, lane: PaneLane): boolean {
    const entry = lane.pending.shift();
    if (!entry || entry.generation !== this.generation) return false;
    lane.inFlight.add(entry);
    this.writeEntry(paneId, lane, entry);
    return true;
  }

  private startMouse(paneId: string, lane: PaneLane): boolean {
    const now = this.clock.now();
    const readyAt = lane.writtenAt === null ? now : this.mouseReadyAt(lane);
    if (now < readyAt) {
      this.schedule(paneId, lane, readyAt);
      return false;
    }
    this.clearTimer(lane);
    const entry = lane.mousePending.shift();
    if (!entry || entry.generation !== this.generation) return false;
    lane.inFlight.add(entry);
    // 只有「上一条写入时本条已在排队」的间隔才是应用的消化节拍，空闲间隔不算
    if (lane.lastMouseWriteAt !== null && entry.enqueuedAt <= lane.lastMouseWriteAt) {
      const sample = clamp(now - lane.lastMouseWriteAt, 1, 250);
      lane.cadenceMs += 0.25 * (sample - lane.cadenceMs);
    }
    lane.lastMouseWriteAt = now;
    lane.active = entry;
    lane.outputSeen = false;
    lane.frameComplete = false;
    this.writeEntry(paneId, lane, entry);
    return true;
  }

  private mouseReadyAt(lane: PaneLane): number {
    const writtenAt = lane.writtenAt ?? 0;
    if (!this.outputGate) return writtenAt;
    if (!lane.outputSeen) return writtenAt + lane.fallbackMs;
    if (lane.frameComplete) return writtenAt + FRAME_END_SPACING_MS;
    // 同步帧还没画完：半帧输出不能当作已消费，只留超时兜底
    if (lane.reporting.inFrame) return writtenAt + lane.fallbackMs;
    return Math.min(
      writtenAt + lane.fallbackMs,
      Math.max(writtenAt + MIN_SPACING_MS, lane.lastOutputAt + OUTPUT_QUIET_MS)
    );
  }

  private writeEntry(paneId: string, lane: PaneLane, entry: InputEntry): void {
    let acknowledged = false;
    const ack = () => {
      if (acknowledged || !this.isCurrent(paneId, lane) || !lane.inFlight.delete(entry)) return;
      acknowledged = true;
      if (lane.active === entry) lane.active = null;
      // 同一 stdout chunk 中 %end 后的输出必须同步看到 ack；间隔也从此刻起算。
      if (entry.mouse) {
        lane.writtenAt = this.clock.now();
        lane.fallbackMs = clamp(4 * lane.responseMs, 40, 250);
      }
      entry.resolve();
      this.pump(paneId, lane);
    };
    const fail = (error: unknown) => {
      entry.reject(error);
      if (!this.isCurrent(paneId, lane)) return;
      if (isQueueFullError(error)) {
        lane.inFlight.delete(entry);
        if (lane.active === entry) lane.active = null;
        this.pump(paneId, lane);
        return;
      }
      this.dropPane(paneId);
      this.onError(error);
    };
    try {
      const result = this.dispatch(paneId, lane, entry, ack);
      if (result) void result.then(ack, fail);
      else ack();
    } catch (error) {
      fail(error);
    }
  }

  private dispatch(paneId: string, lane: PaneLane, entry: InputEntry, ack: () => void) {
    const { bytes, mouse, submission } = entry;
    if (mouse && !this.mouseGate.stillAllowed(lane, mouse)) return;
    if (
      mouse?.headerColumn &&
      this.options.codexHeader &&
      lane.reporting.state.codexFallback &&
      lane.reporting.state.tracking === 'none'
    ) {
      const epoch = lane.mouseQueryEpoch;
      return this.options.codexHeader(paneId, bytes, mouse.headerColumn).then((payload) => {
        if (!payload || epoch !== lane.mouseQueryEpoch || !submission.isValid()) return;
        return this.write(paneId, payload, ack, submission);
      });
    }
    return this.write(paneId, bytes, ack, submission);
  }

  private isCurrent(paneId: string, lane: PaneLane): boolean {
    return (
      this.transportReady && lane.generation === this.generation && this.panes.get(paneId) === lane
    );
  }

  private schedule(paneId: string, lane: PaneLane, readyAt: number): void {
    if (lane.timerAt === readyAt) return;
    this.clearTimer(lane);
    lane.timerAt = readyAt;
    lane.timer = this.clock.setTimeout(
      () => {
        lane.timer = null;
        lane.timerAt = null;
        this.pump(paneId, lane);
      },
      Math.max(0, readyAt - this.clock.now())
    );
  }

  private clearTimer(lane: PaneLane): void {
    if (lane.timer === null) return;
    this.clock.clearTimeout(lane.timer);
    lane.timer = null;
    lane.timerAt = null;
  }

  private noteDrop(paneId: string, lane: PaneLane): void {
    lane.dropped += 1;
    const now = this.clock.now();
    if (now - lane.lastDropLogAt < 5_000) return;
    lane.lastDropLogAt = now;
    this.warn(
      `[tmux][input-lane] pane=${paneId} dropped=${lane.dropped} pending=${lane.mousePending.length} response_ms=${Math.round(lane.responseMs)} cadence_ms=${Math.round(lane.cadenceMs)}`
    );
  }
}
