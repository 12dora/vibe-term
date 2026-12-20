import { CanvasRenderer } from './canvas-renderer';
import type { FileLinkContext } from './file-path';
import { type GhosttyBindings, getGhosttyBindings } from './ghostty-wasm';
import {
  type GhosttyRenderStateResources,
  createRenderState,
  disposeRenderStateResources,
} from './render-state';
import type { SelectionMode } from './selection-model';
import { TerminalBuffer } from './terminal-buffer';
import { DEFAULT_COLS, DEFAULT_ROWS, GHOSTTY_MODE_ANY_MOUSE } from './terminal-constants';
import { TerminalDomSurface } from './terminal-dom';
import {
  type TerminalInputContext,
  bindClipboardEvents,
  bindCompositionEvents,
  bindInputEvents,
  bindKeyboardEvents,
  createTerminalInputState,
} from './terminal-input';
import {
  type TerminalHandles,
  TerminalInputBridge,
  pointerLikeEventToGhosttyMods,
} from './terminal-input-bridge';
import { TerminalLinkActivation } from './terminal-link-activation';
import { TerminalOutputSink } from './terminal-output-sink';
import {
  GHOSTTY_MOUSE_BUTTON_LEFT,
  type PointerClientPoint,
  type PointerEventContext,
  SYNTHETIC_MOUSE_SUPPRESS_MS,
  bindMouseEvents,
} from './terminal-pointer';
import { TerminalPrediction } from './terminal-prediction';
import { type RenderSnapshot, TerminalRenderCoordinator } from './terminal-render-coordinator';
import { TerminalSelection, selectionModeFromClickDetail } from './terminal-selection';
import { writeSelectionTextProbe } from './terminal-selection-probe';
import type {
  CompatibleTerminalLike,
  GhosttyCellDimensions,
  GhosttyCursorViewportRect,
  GhosttyPanDelta,
  GhosttyPanMetrics,
  GhosttyRenderCursor,
  GhosttyRenderRow,
  GhosttyTerminalInitOptions,
  GhosttyTerminalModeSnapshot,
  GhosttyTerminalSize,
  GhosttyViewportGesture,
  TerminalDisposable,
  TerminalPredictionHost,
} from './types';
import { horizontalWheelPixels } from './wheel-delta';

const TERMINAL_ENGINE = 'ghostty-official';

// 终端控制器：持有 WASM handle 生命周期，串起 DOM 外壳、输入编码、渲染编排与选择状态机，对外暴露 xterm 兼容 API。
export class GhosttyTerminalController implements CompatibleTerminalLike {
  readonly buffer = new TerminalBuffer();
  readonly options: GhosttyTerminalInitOptions;
  // xterm 兼容：cell 尺寸与 DOM 外壳共用同一对象，测量结果就地写入。
  readonly _core: { _renderService: { dimensions: { css: { cell: GhosttyCellDimensions } } } };
  readonly prediction: TerminalPredictionHost;

  element: HTMLElement | null = null;
  textarea: HTMLElement | null = null;
  cols = DEFAULT_COLS;
  rows = DEFAULT_ROWS;

  private readonly bindings: GhosttyBindings;
  private readonly handles: TerminalHandles;
  private readonly renderState: GhosttyRenderStateResources;
  private readonly dom: TerminalDomSurface;
  private readonly input: TerminalInputBridge;
  private readonly renderCoordinator: TerminalRenderCoordinator;
  private readonly selection: TerminalSelection;
  private readonly predictionRuntime: TerminalPrediction;
  private readonly output: TerminalOutputSink;
  private readonly inputState = createTerminalInputState();
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly selectionListeners = new Set<(text: string | null) => void>();
  private readonly links = new TerminalLinkActivation();
  private readonly addons = new Set<{ dispose: () => void }>();
  private readonly domEventDisposers: Array<() => void> = [];
  private fileLinkContext: FileLinkContext | null = null;
  private lastNotifiedSelectionText: string | null = null;
  private disposed = false;
  private disableStdin: boolean;
  private customKeyEventHandler: (event: KeyboardEvent) => boolean = () => true;

  private constructor(
    bindings: GhosttyBindings,
    handles: TerminalHandles,
    renderState: GhosttyRenderStateResources,
    options: GhosttyTerminalInitOptions
  ) {
    this.bindings = bindings;
    this.handles = handles;
    this.renderState = renderState;
    this.options = options;
    this.disableStdin = Boolean(options.disableStdin);
    this.dom = new TerminalDomSurface(options);
    this._core = { _renderService: { dimensions: { css: { cell: this.dom.cell } } } };
    this.input = new TerminalInputBridge(bindings, handles, {
      cellDimensions: () => this.dom.cell,
      screenBounds: () => this.dom.screenBounds(),
      isInputDisabled: () => this.disableStdin,
      emitData: (data) => this.emitData(data),
      viewportCols: () => this.cols,
      viewportRows: () => this.rows,
      scrollLines: (amount) => this.scrollLines(amount),
      alternateMouse: options.alternateMouse,
      canScrollLines: (direction) => this.canScrollLines(direction),
      flushPendingOutput: () => this.output.flush(),
    });
    this.renderCoordinator = new TerminalRenderCoordinator(
      bindings,
      handles.terminal,
      renderState,
      {
        cellDimensions: () => this.dom.cell,
        screenBounds: () => this.dom.screenBounds(),
        viewportCols: () => this.cols,
        viewportRows: () => this.rows,
        selectionRects: (offset, rows) => this.selection.projectRects(offset, rows),
        selectionText: () => this.selection.getText(),
        selectionColor: () => this.options.theme.selectionBackground,
        fileLinkContext: () => this.fileLinkContext,
        onSnapshot: (snapshot) => this.applyRenderSnapshot(snapshot),
        onSelectionText: (text) => this.updateSelectionTextProbe(text),
      }
    );
    this.output = new TerminalOutputSink({
      writeVt: (data) => this.bindings.writeVt(this.handles.terminal, data),
      input: this.input,
      render: this.renderCoordinator,
    });
    this.selection = new TerminalSelection({
      getLineModel: (line) => this.renderCoordinator.getLineModel(line),
      hitTest: (clientX, clientY) => this.renderCoordinator.hitTest(clientX, clientY),
      getScreenBounds: () => this.dom.screenBounds(),
      scrollViewportBy: (delta) => {
        this.output.flush();
        const before = this.bindings.readScrollbar(this.handles.terminal).offset;
        this.bindings.scrollViewportDelta(this.handles.terminal, delta);
        return this.bindings.readScrollbar(this.handles.terminal).offset !== before;
      },
      render: () => {
        this.renderCoordinator.renderNow();
      },
      renderSelection: () => {
        this.renderCoordinator.scheduleSelectionRepaint();
      },
    });
    this.predictionRuntime = new TerminalPrediction(bindings, this.input, this.renderCoordinator);
    this.prediction = this.predictionRuntime.host;
  }

  static async create(options: GhosttyTerminalInitOptions): Promise<GhosttyTerminalController> {
    const bindings = await getGhosttyBindings();
    const terminalHandle = bindings.createTerminal(
      options.cols ?? DEFAULT_COLS,
      options.rows ?? DEFAULT_ROWS,
      options.scrollback
    );
    let keyEncoderHandle = 0;
    let mouseEncoderHandle = 0;
    let renderState: GhosttyRenderStateResources | null = null;

    try {
      bindings.setTerminalTheme(terminalHandle, options.theme);
      keyEncoderHandle = bindings.createKeyEncoder();
      mouseEncoderHandle = bindings.createMouseEncoder();
      renderState = createRenderState(bindings);

      const controller = new GhosttyTerminalController(
        bindings,
        {
          terminal: terminalHandle,
          keyEncoder: keyEncoderHandle,
          mouseEncoder: mouseEncoderHandle,
        },
        renderState,
        options
      );
      controller.cols = options.cols ?? DEFAULT_COLS;
      controller.rows = options.rows ?? DEFAULT_ROWS;
      return controller;
    } catch (error) {
      if (renderState) {
        disposeRenderStateResources(renderState);
      }
      if (keyEncoderHandle !== 0) {
        bindings.freeKeyEncoder(keyEncoderHandle);
      }
      if (mouseEncoderHandle !== 0) {
        bindings.freeMouseEncoder(mouseEncoderHandle);
      }
      bindings.freeTerminal(terminalHandle);
      throw error;
    }
  }

  open(container: HTMLElement): void {
    if (this.disposed || this.dom.mounted) {
      return;
    }

    const screen = this.dom.mount(container);
    this.element = this.dom.element;
    this.textarea = this.dom.textarea;
    this.renderCoordinator.attach(
      new CanvasRenderer({
        screenElement: screen,
        theme: this.options.theme,
        fontFamily: this.options.fontFamily,
        fontSize: this.options.fontSize,
        onSurfaceSize: (width, height) => this.dom.setContentSurfaceSize(width, height),
      })
    );

    this.dom.syncInputState(this.disableStdin);
    this.bindDomEvents();
    this.dom.measureCellDimensions();

    const measured = this.dom.measureSize();
    if (measured) {
      this.resize(measured.cols, measured.rows);
    } else {
      this.renderCoordinator.renderNow();
    }
  }

  loadAddon(addon: {
    activate: (terminal: CompatibleTerminalLike) => void;
    dispose: () => void;
  }): void {
    addon.activate(this);
    this.addons.add(addon);
  }

  onData(callback: (data: string) => void): TerminalDisposable {
    return this.subscribe(this.dataListeners, callback);
  }

  onSelectionChange(callback: (text: string | null) => void): TerminalDisposable {
    return this.subscribe(this.selectionListeners, callback);
  }

  onLinkActivated(callback: (url: string) => void): TerminalDisposable {
    return this.links.onUrl(callback);
  }

  onFileLinkActivated(callback: (path: string) => void): TerminalDisposable {
    return this.links.onFile(callback);
  }

  // 隐藏期间积压超出上限、字节已丢弃：宿主须重拉快照重同步（reset 后才会再次触发）。
  onOutputOverflow(callback: () => void): TerminalDisposable {
    return this.output.onOverflow(callback);
  }

  attachCustomKeyEventHandler(callback: (event: KeyboardEvent) => boolean): void {
    // 宿主的 handler 可能自己把输入发出去（如 Shift+Enter 直接走 store 发 ESC[13;2u），
    // 不经过 emitData：先把合并窗口里挂起的滚轮上报字节发掉，否则顺序会被这条插队。
    this.customKeyEventHandler = (event) => {
      this.input.flushMouseReports();
      return callback(event);
    };
  }

  // 宿主注入文件链接上下文（pane cwd + 该设备已启用授权根）。null 关闭文件链接识别。
  // 候选检测缓存与上下文无关（有效性在使用时过滤），无需失效，仅需重算 overlay。
  setFileLinkContext(context: FileLinkContext | null): void {
    if (this.disposed) {
      return;
    }
    this.fileLinkContext =
      context && context.rootPaths.length > 0
        ? { cwd: context.cwd ?? null, rootPaths: [...context.rootPaths] }
        : null;
    this.renderCoordinator.scheduleLinkOverlayUpdate();
  }

  hasSelection(): boolean {
    return this.selection.hasSelection();
  }

  getSelection(): string {
    return this.selection.getText() ?? '';
  }

  clearSelection(): void {
    if (this.disposed) {
      return;
    }

    this.clearSelectionState();
  }

  startTouchSelection(clientX: number, clientY: number, mode: SelectionMode = 'word'): boolean {
    if (this.disposed) {
      return false;
    }

    return this.selection.begin(clientX, clientY, mode);
  }

  updateTouchSelection(clientX: number, clientY: number): void {
    if (this.disposed) {
      return;
    }

    this.selection.update(clientX, clientY);
  }

  endTouchSelection(): void {
    if (this.disposed || !this.selection.dragging) {
      return;
    }

    this.selection.endDrag();
    this.renderCoordinator.renderNow();
  }

  write(data: string | Uint8Array): void {
    if (this.disposed) {
      return;
    }

    this.output.write(data);
  }

  // 隐藏 pane 只攒输出不解析；恢复可见时先一次性解析，再由渲染编排强制整屏重绘。
  setRenderSuspended(suspended: boolean): void {
    if (this.disposed || this.output.suspended === suspended) {
      return;
    }

    // 恢复可见时解析积压可能抛错：此时 output 已翻成可见，渲染也必须跟着恢复，
    // 否则两边状态撕裂，之后同值调用在上面早退，pane 永久不渲染。
    try {
      this.output.setSuspended(suspended);
    } finally {
      this.renderCoordinator.setRenderSuspended(suspended);
    }
  }

  clearMouseTrackingModes(): void {
    if (this.disposed) {
      return;
    }

    this.input.clearMouseTrackingModes();
  }

  reset(): void {
    if (this.disposed) {
      return;
    }

    // RIS 取代积压的输出：先丢弃，免得下面任何一步把它解析进即将被重置的内核。
    this.output.discard();
    this.renderCoordinator.invalidateLines();
    this.predictionRuntime.invalidate();
    this.clearSelectionState(false);
    this.input.resetPointerGesture();
    this.bindings.resetTerminal(this.handles.terminal);
    this.input.invalidateModeCache();
    this.input.reconcileTrackingModes();
    this.renderCoordinator.schedule();
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }

    this.renderCoordinator.renderNow();
  }

  // 标记 renderer.render 必须全画所有行，并立即同步执行（不等 rAF）。
  // 用于 canonical 首屏快照写入等需要内容立即可见的场景：
  // DOM 重插入或容器尺寸变化后 canvas 位图可能已被 resize 清空，但 ghostty 内核
  // 未必同步报 dirty='full'（issue #45 bug 3）。同步 render 消除 rAF 延迟。
  forceFullRepaint(): void {
    if (this.disposed) {
      return;
    }

    this.renderCoordinator.forceFullRepaint();
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) {
      return;
    }

    const nextCols = Math.max(2, Math.floor(cols));
    const nextRows = Math.max(2, Math.floor(rows));
    if (nextCols === this.cols && nextRows === this.rows) {
      return;
    }
    // 积压的输出按旧尺寸产生，必须先于 resize 解析。
    this.output.flush();
    // 先落内核再提交本地状态：WASM 抛错时 cols/rows 保持旧值，同尺寸重试仍会走到这里；
    // 反过来先写字段会让「控制器尺寸 == 目标尺寸」永久成立而早退，尺寸再也对不回去。
    this.bindings.resizeTerminal(this.handles.terminal, nextCols, nextRows, this.dom.cell);
    this.input.invalidateModeCache();
    this.input.resetMouseEncoder();
    this.cols = nextCols;
    this.rows = nextRows;
    this.renderCoordinator.invalidateLines();
    this.predictionRuntime.invalidate();
    this.clearSelectionState(false);
    this.renderCoordinator.schedule();
  }

  // 返回视口偏移是否真的变了。滚动渲染走 rAF 合并：wheel / touchmove 事件率是
  // 60–120Hz，同步全渲染会把一帧内除最后一次以外的结果全部作废并阻塞合成；而
  // 「是否真的滚动了」调用方仍要同步知道（决定 preventDefault），故由两次极廉价的
  // readScrollbar 判定，与渲染时机解耦。
  scrollLines(amount: number): boolean {
    if (this.disposed || amount === 0) {
      return false;
    }

    this.output.flush();
    const before = this.bindings.readScrollbar(this.handles.terminal).offset;
    this.bindings.scrollViewportDelta(this.handles.terminal, amount);
    if (this.bindings.readScrollbar(this.handles.terminal).offset === before) {
      return false;
    }

    this.renderCoordinator.schedule();
    return true;
  }

  private canScrollLines(direction: number): boolean {
    if (this.disposed || direction === 0) {
      return false;
    }

    this.output.flush();
    const { total, offset, len } = this.bindings.readScrollbar(this.handles.terminal);
    const maxOffset = Math.max(0, total - len);
    return direction < 0 ? offset > 0 : offset < maxOffset;
  }

  // 跳顶 / 跳底是一次性动作（快捷键、切 pane 后归位），不存在事件率问题，
  // 保持同步渲染：调用方紧接着就会读 buffer.active.viewportY。
  scrollToTop(): boolean {
    return this.jumpViewport(() => this.bindings.scrollViewportTop(this.handles.terminal));
  }

  scrollToBottom(): boolean {
    return this.jumpViewport(() => this.bindings.scrollViewportBottom(this.handles.terminal));
  }

  private jumpViewport(apply: () => void): boolean {
    if (this.disposed) {
      return false;
    }

    this.output.flush();
    const before = this.bindings.readScrollbar(this.handles.terminal).offset;
    apply();
    this.renderCoordinator.renderNow();
    return this.bindings.readScrollbar(this.handles.terminal).offset !== before;
  }

  // 视口距底部的行数，等价于渲染后的 buffer.active.baseY - viewportY，但直接读内核
  // scrollbar，不必等下一帧渲染落地——快照重写前捕获滚动位置需要即时值。
  viewportDistanceFromBottom(): number {
    if (this.disposed) {
      return 0;
    }

    this.output.flush();
    const { total, offset, len } = this.bindings.readScrollbar(this.handles.terminal);
    return Math.max(0, Math.max(0, total - len) - offset);
  }

  exportModeSnapshot(): GhosttyTerminalModeSnapshot {
    return this.input.exportModeSnapshot();
  }

  restoreModeSnapshot(snapshot: GhosttyTerminalModeSnapshot): void {
    this.input.restoreModeSnapshot(snapshot);
  }

  // 触摸路由用的有效上报判定：折叠 disposed/disableStdin，hook 据此决定手势分支
  isMouseReporting(): boolean {
    return !this.disposed && !this.disableStdin && this.input.routingState().mouseReporting;
  }

  isAlternateMouseScrollEnabled(): boolean {
    return !this.disposed && this.input.isAlternateMouseClickEnabled();
  }

  // 触摸手势 → 鼠标上报（button 恒为左键，mods=0）。返回 false = 模式已关/编码失败，
  // 调用方（useMobileTouch 状态机）据此中止手势。触摸按钮状态由调用方独占维护，
  // 不写 pressedMouseButtons/mouseDragActive（二者被 clearSelectionState 与真实鼠标共享）。
  sendTouchMouseEvent(event: {
    action: 'press' | 'motion' | 'release';
    clientX: number;
    clientY: number;
  }): boolean {
    if (!this.isMouseReporting()) {
      return false;
    }
    if (event.action === 'press') {
      this.dom.showScrollbarTransient();
      this.clearSelectionState();
    }
    return this.input.emitMouseInput({
      action: event.action,
      button: GHOSTTY_MOUSE_BUTTON_LEFT,
      clientX: event.clientX,
      clientY: event.clientY,
      mods: 0,
      anyButtonPressed: event.action !== 'release',
    });
  }

  // 触屏轻点：与无修饰单击同一策略（上报判定折叠 disableStdin，只读视图的轻点从不上报）。
  // 返回 true 表示链接已交给监听器打开，调用方跳过该次 tap 的上报与聚焦。
  openLinkAt(clientX: number, clientY: number, trigger: 'tap'): boolean {
    const hit = this.disposed ? null : this.renderCoordinator.linkAt(clientX, clientY);
    return this.links.open(hit, trigger, this.isMouseReporting());
  }

  // 触摸手势被消费后调用：开启合成鼠标抑制窗（自 touchend 时刻起算）
  noteTouchHandled(): void {
    this.input.mouse.suppressSyntheticUntil = Date.now() + SYNTHETIC_MOUSE_SUPPRESS_MS;
  }

  // follower 模式：本地保留 PTY 的完整 cols×rows，超出容器的部分由平移视口承载。
  setViewportPan(enabled: boolean): void {
    if (this.disposed) {
      return;
    }

    this.dom.setViewportPan(enabled);
  }

  panMetrics(): GhosttyPanMetrics | null {
    return this.disposed ? null : this.dom.panMetrics();
  }

  panBy(deltaX: number, deltaY: number): GhosttyPanDelta {
    if (this.disposed) {
      return { deltaX: 0, deltaY: 0 };
    }

    return this.dom.panBy(deltaX, deltaY);
  }

  handleViewportGesture(gesture: GhosttyViewportGesture): boolean {
    if (this.disposed) return false;
    return this.consumeGestureAsPanX(gesture) || this.input.handleViewportGesture(gesture);
  }

  // 桌面端：纵向滚轮仍是 scrollback（语义不变），横向滚轮 / Shift+滚轮平移 X。
  // 上报模式下横向滚轮要编码成鼠标按钮 6/7，绝不能被平移截胡。
  private consumeGestureAsPanX(gesture: GhosttyViewportGesture): boolean {
    if (gesture.source !== 'wheel' || gesture.ctrlKey || this.isMouseReporting()) {
      return false;
    }

    const raw = horizontalWheelPixels(gesture, this.dom.cell.width, this.cols);
    if (!raw) return false;
    const metrics = this.dom.panMetrics();
    if (!metrics || metrics.overflowX <= 0) {
      return false;
    }

    return this.panBy(raw, 0).deltaX !== 0;
  }

  paste(data: string): void {
    if (this.disposed || this.disableStdin || !data) {
      return;
    }

    const encoded = this.input.encodePaste(data);
    if (!encoded) {
      return;
    }

    this.emitData(encoded);
  }

  focus(): void {
    this.dom.focusTextarea();
  }

  // 返回光标在 client 坐标系的上/下沿（issue #27「光标对齐」键盘模式用）。
  // 仅当本终端聚焦且光标可见有值时返回，否则 null——避让 hook 据此回退到整页上移
  // （编辑器模式、其他终端聚焦、全屏程序隐藏光标等场景）。复用每帧 render 缓存的
  // 光标快照，不新建临时 render state。
  getCursorViewportRect(): GhosttyCursorViewportRect | null {
    if (this.disposed) {
      return null;
    }
    const cursor = this.renderCoordinator.cursor;
    if (!cursor || !cursor.visible || cursor.y === null || !this.dom.isTextareaFocused()) {
      return null;
    }
    // 键盘避让的 follow 循环每帧读一次，且紧跟在 <main> 的 transform 之后：
    // transform 不发任何事件，吃缓存会用上一帧的位置算出错位的避让量。
    const bounds = this.dom.measureScreenBounds();
    const { height } = this.dom.cell;
    if (!bounds || height <= 0) {
      return null;
    }
    const top = bounds.top + cursor.y * height;
    return { top, bottom: top + height };
  }

  getSelectionViewportRect() {
    if (this.disposed) return null;
    const { selection, buffer, rows, dom } = this;
    return selection.viewportRect(buffer.active.viewportY, rows, dom);
  }

  getRendererKind(): string {
    return this.renderCoordinator.rendererKind;
  }

  // 实时 cell 尺寸对象（与 _core._renderService.dimensions.css.cell 同一引用）。
  // 鼠标坐标换算与 hit-test 同源，e2e（apps/fe/tests 的 readCellDimensions）据此
  // 把 client 坐标折算成行列，必须是公开只读入口而非内部字段。
  cellDimensions(): GhosttyCellDimensions {
    return this.dom.cell;
  }

  // 最近一帧渲染快照的光标（视口相对坐标：y 是视口内行号，不是绝对行号）。
  // 供 e2e 对齐校验与诊断读取，语义与 render 时缓存的 meta.cursor 完全一致。
  get lastCursor(): GhosttyRenderCursor | null {
    return this.renderCoordinator.cursor;
  }

  // 以下三个只读入口仅供 e2e 诊断（readTerminalInternals）定位渲染错位问题。
  get lastViewportRows(): number {
    return this.renderCoordinator.lastViewportRows;
  }

  get lastRenderedRows(): GhosttyRenderRow[] {
    return this.renderCoordinator.lastRenderedRows;
  }

  get terminalHandle(): number {
    return this.handles.terminal;
  }

  setTheme(theme: GhosttyTerminalInitOptions['theme']): void {
    this.output.flush();
    this.bindings.setTerminalTheme(this.handles.terminal, theme);
    this.options.theme = theme;
    this.dom.applyTheme(theme);
    this.renderCoordinator.setTheme(theme);
  }

  setDisableStdin(disabled: boolean): void {
    this.disableStdin = disabled;
    if (disabled) {
      this.input.discardMouseReports();
    }
    this.dom.syncInputState(this.disableStdin);
  }

  setFocused(focused: boolean): void {
    this.dom.setFocused(focused);
  }

  measureSizeFromElement(): GhosttyTerminalSize | null {
    return this.dom.measureSize();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;

    this.renderCoordinator.cancelPending();
    this.input.discardMouseReports();
    this.selection.dispose();
    this.updateSelectionTextProbe(null);
    this.clearDomEventListeners();
    this.dom.cancelScrollbarFade();
    this.renderCoordinator.cancelLinkOverlay();
    this.output.dispose();

    for (const addon of this.addons) {
      addon.dispose();
    }
    this.addons.clear();

    this.predictionRuntime.dispose();
    this.renderCoordinator.dispose();
    this.dom.dispose();
    this.element = null;
    this.textarea = null;

    disposeRenderStateResources(this.renderState);
    this.bindings.freeMouseEncoder(this.handles.mouseEncoder);
    this.bindings.freeKeyEncoder(this.handles.keyEncoder);
    this.bindings.freeTerminal(this.handles.terminal);
  }

  private subscribe<T>(listeners: Set<T>, callback: T): TerminalDisposable {
    listeners.add(callback);
    return {
      dispose: () => {
        listeners.delete(callback);
      },
    };
  }

  private applyRenderSnapshot(snapshot: RenderSnapshot): void {
    const { scrollbar } = snapshot;
    this.cols = snapshot.cols;
    this.rows = snapshot.rows;
    this.buffer.setViewport(
      scrollbar.offset,
      Math.max(0, scrollbar.total - scrollbar.len),
      scrollbar.total,
      snapshot.visibleLines
    );
    this.updateSelectionTextProbe(snapshot.selectionText);
    this.dom.updateScrollbar(scrollbar);
    this.predictionRuntime.noteRender(snapshot);
  }

  private bindDomEvents(): void {
    const root = this.dom.element;
    const textarea = this.dom.textarea;
    if (!root || !textarea) {
      return;
    }

    const inputContext = this.inputContext();
    this.domEventDisposers.push(
      bindMouseEvents(root, this.dom.screenElement ?? root, this.pointerContext()),
      bindKeyboardEvents(textarea, inputContext),
      bindCompositionEvents(textarea, inputContext),
      bindClipboardEvents(textarea, inputContext),
      bindInputEvents(textarea, inputContext)
    );
  }

  private pointerContext(): PointerEventContext {
    return {
      mouse: this.input.mouse,
      isInputDisabled: () => this.disableStdin,
      focusTerminal: () => this.focus(),
      showScrollbarTransient: () => this.dom.showScrollbarTransient(),
      getInputRoutingState: () => this.input.routingState(),
      isAnyEventTrackingEnabled: () => this.input.isModeEnabled(GHOSTTY_MODE_ANY_MOUSE),
      pointerMods: (event) => pointerLikeEventToGhosttyMods(event),
      emitMouseInput: (request) => this.input.emitMouseInput(request),
      isAlternateMouseClickEnabled: () => this.input.isAlternateMouseClickEnabled(),
      emitAlternateMouseClick: (point) => this.input.emitAlternateMouseClick(point),
      clearSelection: () => this.clearSelectionState(),
      cellAtClient: (clientX, clientY) => this.renderCoordinator.hitTest(clientX, clientY),
      linkAtClient: (clientX, clientY) => this.renderCoordinator.linkAt(clientX, clientY),
      activateLink: (hit) => this.links.activate(hit),
      setLinkCursor: (active, title) => this.dom.setLinkCursor(active, title),
      beginPointerSelection: (event) => this.beginPointerSelection(event),
      updatePointerSelection: (event) => this.updatePointerSelection(event),
      finishPointerSelection: (event) => this.finishPointerSelection(event),
      handleViewportGesture: (gesture) => this.handleViewportGesture(gesture),
    };
  }

  private inputContext(): TerminalInputContext {
    return {
      state: this.inputState,
      isInputDisabled: () => this.disableStdin,
      getSelectionText: () => this.selection.getText(),
      clearSelection: () => this.clearSelectionState(),
      clearTextarea: () => this.dom.clearTextarea(),
      emitData: (data) => this.emitData(data),
      encodeKeyboardEvent: (event, action) => this.input.encodeKeyboardEvent(event, action),
      encodeSyntheticKey: (code) => this.input.encodeSyntheticKey(code),
      runCustomKeyEventHandler: (event) => this.customKeyEventHandler(event),
      syncTextareaPositionToCursor: () => this.syncTextareaPositionToCursor(),
      paste: (text) => this.paste(text),
    };
  }

  private syncTextareaPositionToCursor(): void {
    // 读主 render 缓存的光标快照，避免在 IME 组字期间消费 WASM dirty
    // 导致后续 rAF 渲染看到 dirty='clean' 而漏画（issue #45 bug 4-C）。
    const cursor = this.renderCoordinator.cursor;
    if (!cursor) {
      return;
    }

    this.dom.positionTextareaAtCursor(cursor.x ?? 0, cursor.y ?? 0);
  }

  private emitData(data: string): void {
    // 键盘 / 粘贴 / 非滚轮鼠标都走这里：先把合并窗口里挂起的滚轮上报字节发掉再发本条。
    this.input.flushMouseReports();
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  private clearSelectionState(repaint = true): void {
    this.selection.reset();
    this.input.resetPointerAccumulation();
    this.inputState.copyShortcutSuppressed = false;
    this.updateSelectionTextProbe(null);

    if (repaint) {
      this.renderCoordinator.renderNow();
    }
  }

  private beginPointerSelection(event: MouseEvent): void {
    this.selection.begin(event.clientX, event.clientY, selectionModeFromClickDetail(event.detail));
  }

  private updatePointerSelection(event: MouseEvent): void {
    this.selection.update(event.clientX, event.clientY);
  }

  private finishPointerSelection(point: PointerClientPoint): void {
    const outcome = this.selection.finishPointerDrag(point.clientX, point.clientY);
    if (outcome === 'clear') {
      this.clearSelectionState();
      return;
    }

    if (outcome === 'keep') {
      this.renderCoordinator.renderNow();
    }
  }

  private updateSelectionTextProbe(value: string | null): void {
    writeSelectionTextProbe(this, value);

    if (value !== this.lastNotifiedSelectionText) {
      this.lastNotifiedSelectionText = value;
      for (const listener of this.selectionListeners) {
        listener(value);
      }
    }
  }

  private clearDomEventListeners(): void {
    while (this.domEventDisposers.length > 0) {
      const dispose = this.domEventDisposers.pop();
      dispose?.();
    }
  }
}

export async function createTerminalController(
  options: GhosttyTerminalInitOptions
): Promise<GhosttyTerminalController> {
  return GhosttyTerminalController.create(options);
}

export { TERMINAL_ENGINE };
