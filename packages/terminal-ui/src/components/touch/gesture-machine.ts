import { hitsSelectionToolbar } from '../selection-dismiss';
import { MouseReportGesture } from './mouse-report-gesture';
import { TouchPanAnchor, planPan } from './pan-gesture';
import {
  type ElementFromPoint,
  documentElementFromPoint,
  hitsScrollbarElement,
  shouldBypassCustomScroll,
} from './scroll-bypass';
import { TouchScrollGesture } from './scroll-gesture';
import { LongPressSelectionGesture } from './selection-gesture';
import {
  TERMINAL_SCREEN_SELECTOR,
  cursorRowFromTerminal,
  shouldSuppressTapSyntheticMouse,
  tapHitsCursorRow,
} from './tap-focus';
import {
  type TouchPoint,
  exceedsMoveTolerance,
  findTouchById,
  terminalLineHeight,
} from './touch-geometry';
import type { ResolveTerminal, TouchGestureState } from './types';

interface PanOutcome {
  panned: boolean;
  remainingY: number;
}

export interface GestureMachineOptions {
  container: Element;
  resolveTerminal: ResolveTerminal;
  elementFromPoint?: ElementFromPoint;
  onSelectionCommitted?: () => void;
  /** 只读终端：点光标行也不 focus，避免弹出软键盘 */
  readOnly?: boolean;
}

function preventIfCancelable(event: Event): void {
  if (event.cancelable) {
    event.preventDefault();
  }
}

export class MobileTouchGestureMachine {
  private state: TouchGestureState = 'idle';
  private touchId: number | null = null;
  private touchStartX = 0;
  private touchStartY = 0;
  private reporting = false;
  private alternateMouseScroll = false;
  /** 本次手势已不再是轻点（越过位移容差 / 真的滚动或平移过 / 出现过第二指）；抬指时据此放弃轻点语义 */
  private tapCancelled = false;

  private readonly container: Element;
  private readonly resolveTerminal: ResolveTerminal;
  private readonly elementFromPoint: ElementFromPoint;
  private readonly onSelectionCommitted?: () => void;
  private readonly readOnly: boolean;
  private readonly scroll: TouchScrollGesture;
  private readonly pan = new TouchPanAnchor();
  private readonly selection = new LongPressSelectionGesture();
  private readonly mouseReport = new MouseReportGesture();

  constructor(options: GestureMachineOptions) {
    this.container = options.container;
    this.resolveTerminal = options.resolveTerminal;
    this.elementFromPoint = options.elementFromPoint ?? documentElementFromPoint;
    this.onSelectionCommitted = options.onSelectionCommitted;
    this.readOnly = options.readOnly === true;
    this.scroll = new TouchScrollGesture(options.container);
  }

  currentState(): TouchGestureState {
    return this.state;
  }

  dispose(): void {
    this.selection.clear();
    this.scroll.cancelFling();
  }

  private resetGesture(): void {
    this.selection.clear();
    this.state = 'idle';
    this.touchId = null;
    this.reporting = false;
    this.alternateMouseScroll = false;
    this.tapCancelled = false;
    this.scroll.resetAccumulator();
    this.pan.reset();
  }

  // 平移分支：仅 follower（终端暴露 panMetrics）且非上报模式生效，且只在轴锁命中的
  // 那一轴超尺寸时才吃位移；纵向到边的余量原样交回 scrollback（嵌套滚动语义）。
  private applyPan(touch: TouchPoint, deltaY: number): PanOutcome {
    const deltaX = this.pan.takeHorizontalDelta(touch.clientX);
    if (this.reporting) {
      return { panned: false, remainingY: deltaY };
    }

    const terminal = this.resolveTerminal();
    const metrics = terminal?.panMetrics?.() ?? null;
    if (!terminal || !metrics || typeof terminal.panBy !== 'function') {
      return { panned: false, remainingY: deltaY };
    }

    const axis = this.pan.resolveAxis(touch.clientX, touch.clientY);
    const plan = planPan(axis, metrics, deltaX, deltaY);
    if (plan.panX === 0 && plan.panY === 0) {
      return { panned: false, remainingY: plan.remainingY };
    }

    const applied = terminal.panBy(plan.panX, plan.panY);
    return {
      panned: applied.deltaX !== 0 || applied.deltaY !== 0,
      remainingY: plan.remainingY,
    };
  }

  // 「轻点」的唯一出口：任何让手势不再是单指原地轻点的事件都经这里。
  // 长按定时器一并解除，避免已滚动/多指的手势还翻成本地选择。
  private cancelTap(): void {
    this.tapCancelled = true;
    this.selection.clear();
  }

  private primaryTouch(touches: TouchList): TouchPoint | null {
    return findTouchById(touches, this.touchId) ?? touches.item(0);
  }

  // 平移视口是否正在生效：follower 开了 viewportPan，且内容表面至少有一轴超尺寸。
  private panViewportActive(): boolean {
    if (this.reporting) {
      return false;
    }
    const terminal = this.resolveTerminal();
    if (!terminal || typeof terminal.panBy !== 'function') {
      return false;
    }
    const metrics = terminal.panMetrics?.() ?? null;
    return Boolean(metrics && (metrics.overflowX > 0 || metrics.overflowY > 0));
  }

  // 两种情况下右缘 36px 热区必须让位给自定义手势，仅在直接命中滚动条元素时才 bypass：
  // - 上报模式（alt-screen TUI）：本地滚动条无意义，热区会变成 TUI 死区；
  // - 平移视口生效时：视口上挂了 touch-action:none，交还原生等于一条既不平移也不
  //   滚动的死带。
  private bypasses(clientX: number, clientY: number, eventTarget: EventTarget | null): boolean {
    if (this.reporting || this.alternateMouseScroll || this.panViewportActive()) {
      return hitsScrollbarElement(clientX, clientY, eventTarget, this.elementFromPoint);
    }
    return shouldBypassCustomScroll(
      this.container,
      clientX,
      clientY,
      eventTarget,
      this.elementFromPoint
    );
  }

  readonly handleTouchStart = (event: TouchEvent): void => {
    if (event.touches.length === 1) {
      this.selection.clear();
      const touch = event.touches.item(0);
      if (!touch) return;

      if (hitsSelectionToolbar(event.target)) {
        this.resetGesture();
        return;
      }

      this.touchId = touch.identifier;
      this.touchStartX = touch.clientX;
      this.touchStartY = touch.clientY;
      this.scroll.anchorSingle(touch.clientY);
      this.pan.anchor(touch.clientX, touch.clientY);

      const terminal = this.resolveTerminal();
      this.reporting = Boolean(terminal?.isMouseReporting?.());
      this.alternateMouseScroll = Boolean(terminal?.isAlternateMouseScrollEnabled?.());

      if (this.bypasses(touch.clientX, touch.clientY, event.target)) {
        this.state = 'bypass';
        return;
      }

      this.state = this.reporting ? 'pending' : 'scroll';
      this.selection.arm(() => {
        const activeTerminal = this.resolveTerminal();
        if (this.selection.start(activeTerminal, this.touchStartX, this.touchStartY)) {
          this.state = 'select';
        }
      });
      return;
    }

    // 出现过第二指的手势永远不是轻点（双指捏合/滚轮）
    this.cancelTap();

    // 第二指加入：tap 待定（pending）→ 双指滚轮；
    // wheel 中触点数变化 → 只重锚质心，不产生 delta
    if (
      this.state === 'pending' ||
      (this.alternateMouseScroll && (this.state === 'scroll' || this.state === 'pan'))
    ) {
      this.state = 'wheel';
      this.scroll.beginWheel(event.touches);
      return;
    }
    if (this.state === 'wheel') {
      this.scroll.anchorWheel(event.touches);
    }
  };

  readonly handleTouchMove = (event: TouchEvent): void => {
    if (this.state === 'idle' || this.state === 'bypass') return;

    if (this.state === 'select') {
      const touch = this.primaryTouch(event.touches);
      if (!touch) return;
      this.selection.update(this.resolveTerminal(), touch.clientX, touch.clientY);
      preventIfCancelable(event);
      return;
    }

    if (this.state === 'wheel') {
      const terminal = this.resolveTerminal();
      this.scroll.handleWheelMove(terminal, event.touches, this.touchStartX);
      preventIfCancelable(event);
      return;
    }

    const touch = this.primaryTouch(event.touches);
    if (!touch) return;

    if (this.state === 'pending') {
      if (!exceedsMoveTolerance(this.touchStartX, this.touchStartY, touch.clientX, touch.clientY)) {
        return;
      }
      // 触摸端不再把单指升级成 TUI 拖拽（press + 流式 motion）：iOS 上单指必须是滚动，
      // 与原生文本 App 一致。上报模式下滚动同样走 handleViewportGesture（终端编码成滚轮
      // 64/65），TUI 里的框选交给长按本地选择。
      this.state = 'scroll';
    }

    // state === 'scroll' | 'pan'：单指滚动/平移路径（上报/非上报共用）
    this.handleSingleFingerMove(touch, event);
  };

  private handleSingleFingerMove(touch: TouchPoint, event: TouchEvent): void {
    if (exceedsMoveTolerance(this.touchStartX, this.touchStartY, touch.clientX, touch.clientY)) {
      this.cancelTap();
    }

    // 滚动途中划入滚动条热区：交还原生（上报态只认真正的滚动条元素，见 bypasses）。
    // 长按定时器必须一并解除：bypass 后 move 直接 return，定时器若仍武装会在原生
    // 滚动条拖拽途中翻成 select 态并起本地选择。
    if (this.bypasses(touch.clientX, touch.clientY, event.target)) {
      this.selection.clear();
      this.state = 'bypass';
      this.scroll.resetAccumulator();
      return;
    }

    // 先平移、余量再滚 scrollback：纵向到边时两者在同一次 move 里接力（嵌套滚动语义）。
    const panOutcome = this.applyPan(touch, this.scroll.takeVerticalDelta(touch.clientY));
    if (panOutcome.panned) {
      this.state = 'pan';
      this.cancelTap();
    }
    if (panOutcome.remainingY === 0) {
      if (panOutcome.panned) {
        preventIfCancelable(event);
      }
      return;
    }

    const outcome = this.scroll.applyVerticalDelta(
      this.resolveTerminal,
      panOutcome.remainingY,
      touch.clientX,
      touch.clientY
    );
    if (outcome?.didScroll) {
      this.cancelTap();
    }
    if (!outcome || !event.cancelable) return;

    if (outcome.didScroll || outcome.atTopWhilePullingDown) {
      event.preventDefault();
    }
  }

  readonly handleTouchEnd = (event: TouchEvent): void => {
    // wheel 态触点减少但未清零：重锚质心继续
    if (this.state === 'wheel' && event.touches.length > 0) {
      this.scroll.anchorWheel(event.touches);
      return;
    }

    if (this.state === 'pending') {
      // preventDefault 抑制 compat mouse 序列（规范保证）：上报模式的轻点发鼠标字节，
      // 焦点只在点中输入行时才显式给出；点中链接则整段让位给打开链接
      const terminal = this.resolveTerminal();
      if (this.openLinkOnTap(terminal, event)) {
        this.resetGesture();
        return;
      }
      this.mouseReport.tap(terminal, this.touchStartX, this.touchStartY);
      terminal?.noteTouchHandled?.();
      preventIfCancelable(event);
      this.focusIfTapHitsInputRow(terminal);
      this.resetGesture();
      return;
    }

    if (this.state === 'select') {
      const terminal = this.resolveTerminal();
      this.selection.end(terminal);
      // 抑制合成 mousedown：否则它会命中鼠标上报/本地选择分支，清掉刚建立的选择
      terminal?.noteTouchHandled?.();
      preventIfCancelable(event);
      this.onSelectionCommitted?.();
      this.resetGesture();
      return;
    }

    if (
      this.state === 'scroll' ||
      this.state === 'pan' ||
      this.state === 'bypass' ||
      this.state === 'wheel'
    ) {
      if (event.touches.length === 0) {
        // 抬指惯性只接 scrollback 这条（pan 途中余量也可能落在 scrollback 上，
        // 是否真起惯性由 TouchScrollGesture 按「本手势是否真的滚过」判定）
        if (this.state === 'scroll' || this.state === 'pan') {
          this.scroll.endGesture();
        }
        this.handleCanvasTap(event);
        this.resetGesture();
      }
      return;
    }

    this.resetGesture();
  };

  // 画布上没滚动起来的那次抬指 = 轻点：合成鼠标序列一律作废（焦点不被隐式改动），
  // 只有点在光标所在行时才显式聚焦、唤起软键盘。
  private handleCanvasTap(event: TouchEvent): void {
    if (!shouldSuppressTapSyntheticMouse({ moved: this.tapCancelled, target: event.target })) {
      return;
    }
    const terminal = this.resolveTerminal();
    // 非上报模式的轻点停在 scroll 态（上报模式走 pending 分支）；平移/滚动条/双指不是轻点
    if (this.state === 'scroll' && this.openLinkOnTap(terminal, event)) {
      return;
    }
    terminal?.noteTouchHandled?.();
    preventIfCancelable(event);
    this.focusIfTapHitsInputRow(terminal);
  }

  // 轻点落在链接上：交给终端按链接策略打开（只读终端同样放行，打开链接不是输入）。
  // 打开后抑制合成鼠标序列，不发上报、不聚焦（不弹软键盘）。
  private openLinkOnTap(terminal: ReturnType<ResolveTerminal>, event: TouchEvent): boolean {
    if (!terminal?.openLinkAt?.(this.touchStartX, this.touchStartY, 'tap')) {
      return false;
    }
    terminal.noteTouchHandled?.();
    preventIfCancelable(event);
    return true;
  }

  // 输入行 = 光标所在行（上下各一行容差）。行号与画布渲染同源（最近一帧的光标快照 +
  // .xterm-screen 的 client 基准），滚回历史时读不到行号，轻点自然不聚焦。
  private focusIfTapHitsInputRow(terminal: ReturnType<ResolveTerminal>): void {
    if (!terminal) {
      return;
    }
    if (this.readOnly || terminal.isInputDisabled?.()) {
      return;
    }
    const screen = this.container.querySelector(TERMINAL_SCREEN_SELECTOR);
    if (!(screen instanceof HTMLElement)) {
      return;
    }
    const hit = tapHitsCursorRow({
      clientY: this.touchStartY,
      screenTop: screen.getBoundingClientRect().top,
      cellHeight: terminalLineHeight(terminal),
      cursorRow: cursorRowFromTerminal(terminal),
    });
    if (hit) {
      terminal.focus?.();
    }
  }

  readonly handleTouchCancel = (event: TouchEvent): void => {
    if (this.state === 'wheel' && event.touches.length > 0) {
      this.scroll.anchorWheel(event.touches);
      return;
    }
    if (this.state === 'select') {
      const terminal = this.resolveTerminal();
      this.selection.end(terminal);
      terminal?.noteTouchHandled?.();
    }
    if (event.touches.length === 0) {
      this.resetGesture();
    }
  };

  readonly handleContextMenu = (event: Event): void => {
    if (this.state === 'select') {
      event.preventDefault();
    }
  };
}
