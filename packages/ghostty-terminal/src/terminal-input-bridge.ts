import { getGhosttyKeyCode, getUnshiftedCodepoint } from './ghostty-keycodes';
import { type GhosttyBindings, keyboardEventToGhosttyMods } from './ghostty-wasm';
import { MouseReportBatcher, type MouseReportBatcherOptions } from './mouse-report-batcher';
import {
  DEFAULT_CELL_HEIGHT,
  DEFAULT_CELL_WIDTH,
  GHOSTTY_MODE_ALT_SCREEN,
  GHOSTTY_MODE_ALT_SCREEN_SAVE,
  GHOSTTY_MODE_ANY_MOUSE,
  GHOSTTY_MODE_BUTTON_MOUSE,
  GHOSTTY_MODE_NORMAL_MOUSE,
  GHOSTTY_MODE_SGR_PIXELS_MOUSE,
  GHOSTTY_MODE_SYNCHRONIZED_OUTPUT,
  GHOSTTY_MODE_X10_MOUSE,
  MOUSE_TRACKING_MODES,
} from './terminal-constants';
import {
  MODE_SNAPSHOT_FIELDS,
  OutputModeScanner,
  pointerLikeEventToGhosttyMods,
  syntheticKeyboardEvent,
} from './terminal-input-modes';
import {
  GHOSTTY_MOUSE_BUTTON_FIVE,
  GHOSTTY_MOUSE_BUTTON_FOUR,
  GHOSTTY_MOUSE_BUTTON_SEVEN,
  GHOSTTY_MOUSE_BUTTON_SIX,
  type InputRoutingState,
  type MouseInputRequest,
  type MouseInputState,
  type PointerClientPoint,
  createMouseInputState,
} from './terminal-pointer';
import { resetPointerGesture, resetReportedPointerGesture } from './terminal-pointer-gesture';
import { alternateClickReport, alternateMouseCell } from './terminal-pointer-shared';
import type {
  GhosttyCellDimensions,
  GhosttyTerminalModeSnapshot,
  GhosttyViewportGesture,
} from './types';
import { WheelGestureState, alternateWheelReport } from './wheel-delta';

export type KeyEncodeAction = 'press' | 'repeat' | 'release';

// 合并窗口的计时注入口，只为单测可控；生产走默认的 performance.now + setTimeout。
export type MouseReportTiming = Omit<MouseReportBatcherOptions, 'emit'>;

export type TerminalHandles = {
  terminal: number;
  keyEncoder: number;
  mouseEncoder: number;
};

export type InputBridgeHost = {
  cellDimensions(): GhosttyCellDimensions;
  screenBounds(): { left: number; top: number; width: number; height: number } | null;
  isInputDisabled(): boolean;
  emitData(data: string): void;
  viewportCols(): number;
  viewportRows(): number;
  // biome-ignore lint/suspicious/noConfusingVoidType: Compatibility with legacy hosts that return void
  scrollLines(amount: number): boolean | void;
  alternateMouse?: () => boolean;
  canScrollLines?(direction: number): boolean;
  // 读写内核状态前把挂起（隐藏 pane）期间攒下的输出先解析掉。
  flushPendingOutput(): void;
};

export { pointerLikeEventToGhosttyMods };

// 输入侧到 WASM 的桥：终端模式查询/下发、按键与鼠标事件编码、滚轮手势的像素→行列换算。
// 只产出待发送的字节并交给宿主 emitData，不碰 DOM、不碰渲染。
export class TerminalInputBridge {
  readonly mouse: MouseInputState = createMouseInputState();

  private readonly wheel = new WheelGestureState();
  private syncOutputModeSupported: boolean | null = null;
  // 模式查询按「代」缓存：每次 isTerminalModeEnabled 都是一次 WASM 导出调用 + 临时内存
  // alloc/free，而一次悬停 / 滚轮就要查最多 7 个模式。任何可能改模式的操作（写 VT、
  // reset、resize、快照恢复、清鼠标上报）都必须 bump 代号，缓存整体作废后按需重查。
  private readonly modeCache = new Map<number, boolean>();
  private modeGeneration = 0;
  // 传给 encodeMouseEvent 的模式查询入口：一次手势内命中同一代缓存，N 行上报只查一轮。
  private readonly modeLookup = (mode: number): boolean => this.isModeEnabled(mode);
  private readonly mouseReports: MouseReportBatcher;
  private readonly outputModes = new OutputModeScanner();

  constructor(
    private readonly bindings: GhosttyBindings,
    private readonly handles: TerminalHandles,
    private readonly host: InputBridgeHost,
    timing: MouseReportTiming = {}
  ) {
    this.mouseReports = new MouseReportBatcher({
      ...timing,
      emit: (payload) => this.host.emitData(payload),
    });
    // 扫描器按流跟踪备用屏，起点按内核校准（宿主此刻还没有输出 sink，直接问内核）
    this.outputModes.reset(
      bindings.isTerminalModeEnabled(handles.terminal, GHOSTTY_MODE_ALT_SCREEN) ||
        bindings.isTerminalModeEnabled(handles.terminal, GHOSTTY_MODE_ALT_SCREEN_SAVE)
    );
  }

  // 挂起的滚轮上报字节必须在任何其他输入之前落地，否则顺序与用户操作相反。
  flushMouseReports(): void {
    this.mouseReports.flush();
  }

  // 退出上报模式 / 禁用输入 / 销毁：窗口里的字节送过去会被应用当普通输入解释，直接丢。
  discardMouseReports(): void {
    this.mouseReports.discard();
  }

  get modeCacheGeneration(): number {
    return this.modeGeneration;
  }

  invalidateModeCache(): void {
    this.modeGeneration += 1;
    this.modeCache.clear();
    // 刚写入的字节可能关掉了上报模式（新一代缓存下重查一次即可判定）。
    if (this.mouseReports.hasPending && !this.routingState().mouseReporting) {
      this.mouseReports.discard();
    }
  }

  isModeEnabled(mode: number): boolean {
    this.host.flushPendingOutput();
    const cached = this.modeCache.get(mode);
    if (cached !== undefined) {
      return cached;
    }
    // 抛错（内核不支持该模式）时不写缓存，交由调用方的兼容分支处理。
    const enabled = this.bindings.isTerminalModeEnabled(this.handles.terminal, mode);
    this.modeCache.set(mode, enabled);
    return enabled;
  }

  isAltScreenActive(): boolean {
    return (
      this.isModeEnabled(GHOSTTY_MODE_ALT_SCREEN) ||
      this.isModeEnabled(GHOSTTY_MODE_ALT_SCREEN_SAVE)
    );
  }

  // 内核不支持 2026 时 isTerminalModeEnabled 会抛错，记住一次就不再试探。
  isSynchronizedOutputActive(): boolean {
    if (this.syncOutputModeSupported === false) {
      return false;
    }
    try {
      const enabled = this.isModeEnabled(GHOSTTY_MODE_SYNCHRONIZED_OUTPUT);
      this.syncOutputModeSupported = true;
      return enabled;
    } catch {
      this.syncOutputModeSupported = false;
      return false;
    }
  }

  routingState(): InputRoutingState {
    const mouseReporting =
      this.isModeEnabled(GHOSTTY_MODE_X10_MOUSE) ||
      this.isModeEnabled(GHOSTTY_MODE_NORMAL_MOUSE) ||
      this.isModeEnabled(GHOSTTY_MODE_BUTTON_MOUSE) ||
      this.isModeEnabled(GHOSTTY_MODE_ANY_MOUSE);
    return { mouseReporting };
  }

  exportModeSnapshot(): GhosttyTerminalModeSnapshot {
    const snapshot = {} as GhosttyTerminalModeSnapshot;
    for (const [field, mode] of MODE_SNAPSHOT_FIELDS) {
      snapshot[field] = this.isModeEnabled(mode);
    }
    return snapshot;
  }

  restoreModeSnapshot(snapshot: GhosttyTerminalModeSnapshot): void {
    this.host.flushPendingOutput();
    this.mouseReports.discard();
    for (const [field, mode] of MODE_SNAPSHOT_FIELDS) {
      this.bindings.setTerminalMode(this.handles.terminal, mode, snapshot[field]);
    }
    this.invalidateModeCache();
    this.reconcileTrackingModes();
    this.bindings.resetMouseEncoder(this.handles.mouseEncoder);
    this.mouse.lastMotionCell = null;
    this.resetPointerAccumulation();
  }

  // 鼠标跟踪模式（9/1000/1002/1003）在 xterm 里是互斥的单一协议，内核却逐位独立记录：
  // DECRST 1000 之后残留的 1003 会让悬停继续上报。每次写入后按扫描出的净效果把内核纠正成
  // 恰好一个（或零个）协议；从备用屏退回主屏时一并关掉，免得 TUI 的上报泄漏给 shell
  // （是否真的在备用屏由扫描器按流跟踪，主屏上冗余的 rmcup 不动主屏程序开的跟踪）。
  applyOutputModeEffects(data: string | Uint8Array): void {
    const effect = this.outputModes.scan(data);
    if (!effect) {
      return;
    }
    let protocol = effect.protocol;
    if (effect.leftAltScreen && !this.isAltScreenActive()) {
      protocol = 0;
    }
    if (protocol === null) {
      return;
    }
    if (protocol === 0) {
      this.clearMouseTrackingModes();
      return;
    }
    for (const mode of MOUSE_TRACKING_MODES) {
      this.bindings.setTerminalMode(this.handles.terminal, mode, mode === protocol);
    }
    this.invalidateModeCache();
  }

  // 内核模式被流外改写（RIS、快照模式恢复）后调用：扫描器丢掉半截序列并按内核校准备用屏状态，
  // 内核里若同时开着多个跟踪模式（旧快照位图）只留能力最强的一个。
  reconcileTrackingModes(): void {
    this.outputModes.reset(this.isAltScreenActive());
    let strongest = -1;
    for (let index = 0; index < MOUSE_TRACKING_MODES.length; index += 1) {
      if (this.isModeEnabled(MOUSE_TRACKING_MODES[index] as number)) strongest = index;
    }
    let changed = false;
    for (let index = 0; index < strongest; index += 1) {
      const mode = MOUSE_TRACKING_MODES[index] as number;
      if (this.isModeEnabled(mode)) {
        this.bindings.setTerminalMode(this.handles.terminal, mode, false);
        changed = true;
      }
    }
    if (changed) this.invalidateModeCache();
  }

  clearMouseTrackingModes(): void {
    this.host.flushPendingOutput();
    for (const mode of MOUSE_TRACKING_MODES) {
      this.bindings.setTerminalMode(this.handles.terminal, mode, false);
    }
    this.invalidateModeCache();
    this.resetMouseEncoder();
    this.mouse.lastMotionCell = null;
    resetReportedPointerGesture(this.mouse);
    this.resetPointerAccumulation();
  }

  resetMouseEncoder(): void {
    this.bindings.resetMouseEncoder(this.handles.mouseEncoder);
  }

  resetPointerGesture(): void {
    resetPointerGesture(this.mouse);
    this.mouse.lastMotionCell = null;
  }

  // 清空选择时连带复位半格滚轮余量。已上报的按下按钮不在此清：它们的 release 仍要补发，
  // 丢失的 mouseup 由 terminal-pointer-gesture 按 event.buttons 收尾。
  resetPointerAccumulation(): void {
    this.wheel.reset();
  }

  encodeKeyboardEvent(event: KeyboardEvent, action: KeyEncodeAction): string | null {
    const keyCode = getGhosttyKeyCode(event.code);
    if (keyCode === 0) {
      return null;
    }

    const utf8 = event.key.length === 1 && !event.ctrlKey && !event.metaKey ? event.key : null;
    this.host.flushPendingOutput();

    return this.bindings.encodeKeyEvent(this.handles.keyEncoder, this.handles.terminal, {
      action,
      keyCode,
      mods: keyboardEventToGhosttyMods(event),
      composing: event.isComposing,
      utf8,
      unshiftedCodepoint: getUnshiftedCodepoint(event.code),
    });
  }

  // 把无 keydown 的输入意图（如 Android beforeinput 的删除）合成成等价按键编码，
  // 与真实 keydown 路径产出一致，避免平台间行为分叉。
  encodeSyntheticKey(code: string): string | null {
    return this.encodeKeyboardEvent(syntheticKeyboardEvent(code), 'press');
  }

  encodePaste(data: string): string | null {
    this.host.flushPendingOutput();
    return this.bindings.encodePaste(this.handles.terminal, data);
  }

  // 非滚轮上报（按下 / 移动 / 抬起）与滚轮共用一条输入流：先把窗口里的滚轮字节发掉再发自己。
  emitMouseInput(request: MouseInputRequest): boolean {
    this.host.flushPendingOutput();
    this.mouseReports.flush();
    const payload = this.encodeMouseInput(request);
    if (payload === null) {
      return false;
    }

    this.host.emitData(payload);
    return true;
  }

  isAlternateMouseClickEnabled(): boolean {
    this.host.flushPendingOutput();
    return (
      !this.host.isInputDisabled() &&
      !this.routingState().mouseReporting &&
      this.isAltScreenActive() &&
      Boolean(this.host.alternateMouse?.())
    );
  }

  emitAlternateMouseClick(point: PointerClientPoint): boolean {
    if (!this.isAlternateMouseClickEnabled()) return false;
    const payload = alternateClickReport(this.host, point);
    if (!payload) return false;
    this.mouseReports.flush();
    this.host.emitData(payload);
    return true;
  }

  private encodeMouseInput(request: MouseInputRequest): string | null {
    if (this.host.isInputDisabled()) {
      return null;
    }

    const rect = this.host.screenBounds();
    if (!rect) {
      return null;
    }

    const cell = this.host.cellDimensions();
    const cellWidth = Math.max(1, cell.width || DEFAULT_CELL_WIDTH);
    const cellHeight = Math.max(1, cell.height || DEFAULT_CELL_HEIGHT);
    const x = Math.max(0, Math.min(Math.max(1, rect.width) - 1, request.clientX - rect.left));
    const y = Math.max(0, Math.min(Math.max(1, rect.height) - 1, request.clientY - rect.top));

    // 真实终端只在跨 cell 时发 motion：同 cell 去重（press 记锚、release 清锚）。
    // 1016（SGR-pixels）是像素粒度语义，不去重。
    const motionCol = Math.floor(x / cellWidth);
    const motionRow = Math.floor(y / cellHeight);
    if (request.action === 'motion' && this.isDuplicateMotion(motionCol, motionRow)) {
      return null;
    }

    const payload = this.bindings.encodeMouseEvent(
      this.handles.mouseEncoder,
      this.handles.terminal,
      {
        action: request.action,
        button: request.button,
        mods: request.mods,
        x,
        y,
        anyButtonPressed: request.anyButtonPressed,
        modes: this.modeLookup,
        screenWidth: Math.max(1, Math.round(rect.width)),
        screenHeight: Math.max(1, Math.round(rect.height)),
        // cell 尺寸不得取整：cssCell 按物理像素网格对齐可为非整数（如 dpr=2 下 15.5），
        // 渲染与 hitTest 均基于该精确值，取整会让行列换算随坐标增大漂移出 off-by-one
        cellWidth,
        cellHeight,
      }
    );
    if (!payload) {
      return null;
    }

    this.mouse.lastMotionCell =
      request.action === 'release' ? null : { col: motionCol, row: motionRow };
    return payload;
  }

  handleViewportGesture(gesture: GhosttyViewportGesture): boolean {
    if (gesture.deltaY === 0 && (gesture.deltaX ?? 0) === 0) {
      return false;
    }

    const routing = this.routingState();
    const alternate = !routing.mouseReporting && this.isAltScreenActive();
    const axes = this.wheel.axes(
      gesture,
      routing.mouseReporting ? 'report' : alternate ? 'alternate' : 'local'
    );
    if (routing.mouseReporting) {
      return this.reportGestureAsMouse(gesture, axes.deltaX, axes.deltaY);
    }

    if (gesture.source === 'wheel' && gesture.ctrlKey) {
      return false;
    }

    // 本地视口没有横向滚动概念，非上报模式只消费纵向
    if (axes.deltaY === 0) {
      return false;
    }
    if (alternate) return this.alternateScroll(gesture, axes.deltaY);
    return this.localScroll(gesture, axes.deltaY);
  }

  // 备用屏没有本地历史。只有明确支持的应用才发滚轮，不合成方向键。
  private alternateScroll(gesture: GhosttyViewportGesture, deltaY: number): boolean {
    const cell =
      gesture.source === 'wheel' && !this.host.isInputDisabled() && this.host.alternateMouse?.()
        ? alternateMouseCell(this.host, gesture)
        : null;
    if (!cell) {
      this.wheel.y.pixels = 0;
      return true;
    }
    const lines = this.gestureToLines(gesture, deltaY);
    if (lines) this.mouseReports.push(alternateWheelReport(lines, this.host.viewportRows(), cell));
    return true;
  }

  private localScroll(gesture: GhosttyViewportGesture, deltaY: number): boolean {
    const lines = this.gestureToLines(gesture, deltaY);
    if (lines === 0) {
      return gesture.source === 'wheel' && (this.host.canScrollLines?.(deltaY) ?? false);
    }

    const didScroll = this.host.scrollLines(lines);
    return typeof didScroll === 'boolean' ? didScroll : true;
  }

  private isDuplicateMotion(col: number, row: number): boolean {
    const anchor = this.mouse.lastMotionCell;
    return (
      !this.isModeEnabled(GHOSTTY_MODE_SGR_PIXELS_MOUSE) &&
      anchor !== null &&
      anchor.col === col &&
      anchor.row === row
    );
  }

  private reportGestureAsMouse(
    gesture: GhosttyViewportGesture,
    deltaX: number,
    deltaY: number
  ): boolean {
    if (this.host.isInputDisabled()) {
      return false;
    }

    const mods = pointerLikeEventToGhosttyMods(gesture);
    const lines = deltaY === 0 ? 0 : this.gestureToLines(gesture, deltaY);
    const columns = this.gestureToColumns(gesture, deltaX);
    if (lines === 0 && columns === 0) {
      // 亚格像素已入累积器：上报模式下消费事件以 preventDefault，避免平移视口双滚或触发返回手势。
      return gesture.source === 'wheel';
    }

    const wheelSteps: ReadonlyArray<readonly [number, number]> = [
      [lines, lines < 0 ? GHOSTTY_MOUSE_BUTTON_FOUR : GHOSTTY_MOUSE_BUTTON_FIVE],
      [columns, columns < 0 ? GHOSTTY_MOUSE_BUTTON_SIX : GHOSTTY_MOUSE_BUTTON_SEVEN],
    ];

    const payloads: string[] = [];
    for (const [amount, button] of wheelSteps) {
      for (let index = 0; index < Math.abs(amount); index += 1) {
        const payload = this.encodeMouseInput({
          action: 'press',
          button,
          clientX: gesture.clientX,
          clientY: gesture.clientY,
          mods,
          anyButtonPressed: this.mouse.pressedButtons.size > 0,
        });
        if (payload !== null) {
          payloads.push(payload);
        }
      }
    }
    if (payloads.length === 0) {
      return false;
    }

    // 一次手势的 N 条序列先拼成一条，再交给尾随窗口与相邻手势合并。
    this.mouseReports.push(payloads.join(''));
    return true;
  }

  private gestureToLines(gesture: GhosttyViewportGesture, delta: number): number {
    const height = this.host.cellDimensions().height || DEFAULT_CELL_HEIGHT;
    return this.wheel.units(gesture, delta, height, this.host.viewportRows(), this.wheel.y);
  }

  private gestureToColumns(gesture: GhosttyViewportGesture, delta: number): number {
    if (!delta) return 0;
    const width = this.host.cellDimensions().width || DEFAULT_CELL_WIDTH;
    return this.wheel.units(gesture, delta, width, this.host.viewportCols(), this.wheel.x);
  }
}
