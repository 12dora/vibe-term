import { type ExplicitUriReader, LinkUnderlineTracker } from './link-underline-tracker';
import type { LinkViewState, TerminalLinkResolver } from './terminal-link-resolver';
import type { LinkUnderlineSegment } from './terminal-links';
import { ThrottledTask } from './terminal-render-loop';
import type { GhosttyRenderRow } from './types';

// 下划线重算节流：只扫可见区，且相邻两次重算至少间隔此值（trailing 保证终态正确）。
const LINK_OVERLAY_THROTTLE_MS = 150;
// 输出流动期间不做链接检测：距上次输出不足此值视为仍在流动，重算顺延；
// 持续不停的输出（转圈动画）最多顺延到 LINK_OVERLAY_MAX_DEFER_MS 再算一次，避免下划线永久过期。
export const LINK_QUIET_MS = 120;
export const LINK_OVERLAY_MAX_DEFER_MS = 1000;
// 最近一次悬停 / 修饰键查询链接后的这段时间内，每帧渲染后预热 OSC 8 URI：
// 指针在终端上时点击随时可能发生，而那一刻内核可能已有未渲染的输出。
export const LINK_HOVER_WINDOW_MS = 2000;

export type LinkUnderlineTarget = {
  drawLinkUnderlines(segments: LinkUnderlineSegment[]): void;
  clearLinkUnderlines(): void;
  /** 下划线层位图被 canvas 尺寸赋值清空的次数：变了就要把仍有效的段重画上去。 */
  readonly linkLayerGeneration?: number;
};

export type LinkOverlayHost = {
  target(): LinkUnderlineTarget | null;
  view(): LinkViewState;
  lastOutputAt(): number;
  /** 排一帧渲染：内核与最近一帧不同步时，OSC 8 URI 只能在下一帧取完行后预热。 */
  requestRender(): void;
};

// 链接的两类工作都避开输出流：OSC 8 每帧预热只在指针悬停期间做，正则检测 + 下划线只在输出静默后做。
// 下划线重算时若还有未读到 URI 的 OSC 8 行而内核又不同步，就借下一帧渲染预热并当帧补画。
export class TerminalLinkOverlay {
  readonly task = new ThrottledTask(LINK_OVERLAY_THROTTLE_MS, () => {
    this.run();
  });
  private deferredSince: number | null = null;
  private hoverUntil = Number.NEGATIVE_INFINITY;
  private warmRequested = false;
  private redrawAfterRender = false;
  private drawnOffset = -1;
  private paintedGeneration = -1;
  private readonly tracker = new LinkUnderlineTracker();
  // 搬移 OSC 8 段时读目标行的 URI：只在内核与已渲染行一致时读，否则当作读不到（只丢不搬）。
  private readonly relocationUri: ExplicitUriReader = (row, segment) => {
    const view = this.host.view();
    if (!view.synced) {
      return null;
    }
    return this.links.explicitUriAt(view, view.offset + row, segment.startCol, segment.endCol);
  };

  constructor(
    private readonly links: TerminalLinkResolver,
    private readonly host: LinkOverlayHost
  ) {}

  noteHover(now = performance.now()): void {
    this.hoverUntil = now + LINK_HOVER_WINDOW_MS;
  }

  // renderNow 取完行之后、任何外部回调之前调用（此刻内核与 renderedRows 一致）。
  afterRows(view: LinkViewState, now = performance.now()): void {
    const requested = this.warmRequested && view.synced;
    if (requested || now < this.hoverUntil) {
      this.links.warm(view);
    }
    if (requested) {
      this.warmRequested = false;
      this.redrawAfterRender = true;
    }
  }

  // 已画的段逐段复核而不是整层清空：滚动按绝对行平移，脏行只丢自身格子或边界变了的段，
  // 段外的变化（行首闪烁的 ●、链接后的计时器）不碰画布。新出现的链接仍等静默后重算。
  // 借帧补画时整体重算即可，不先复核再重画（同帧只落一次笔）。
  afterRender(offset: number, rows: readonly GhosttyRenderRow[]): void {
    if (this.redrawAfterRender) {
      this.redrawAfterRender = false;
      this.update(offset, false);
      return;
    }
    const target = this.host.target();
    if (target && this.drawnOffset !== -1) {
      this.revalidate(target, offset, rows);
    }
    this.task.schedule();
  }

  schedule(): void {
    this.task.schedule();
  }

  cancel(): void {
    this.task.cancel();
    this.deferredSince = null;
    this.warmRequested = false;
    this.redrawAfterRender = false;
  }

  // 行号体系或画布换了（resize / reset / 换渲染器 / 隐藏 / 销毁）：已画的段全部作废并清层。
  reset(): void {
    this.cancel();
    this.tracker.clear();
    this.drawnOffset = -1;
    this.paintedGeneration = -1;
    this.host.target()?.clearLinkUnderlines();
  }

  // 下划线颜色取自主题前景色：换主题后按现有段重画。
  repaint(): void {
    const target = this.host.target();
    if (target && this.tracker.size > 0) {
      this.paint(target);
    }
  }

  // 画布已位图清空（选区层整帧重画触发的 resize）时按现有段补画，常态零开销。
  repaintIfStale(): void {
    const target = this.host.target();
    if (target && this.layerStale(target)) {
      this.paint(target);
    }
  }

  // 内核不同步且有未读到 URI 的 OSC 8 行时，这一刻算出的集合会漏掉这些段：已有下划线就先不动，
  // 借下一帧预热后整体替换（deferUnresolved=false 即那次补画，不再顺延，保证终止）。
  update(offset: number, deferUnresolved = true): void {
    const target = this.host.target();
    if (!target) {
      return;
    }
    const view = this.host.view();
    this.links.warm(view);
    if (!view.synced && this.links.hasUnresolved(view)) {
      this.warmRequested = true;
      this.host.requestRender();
      if (deferUnresolved && this.tracker.size > 0) {
        return;
      }
    }
    const changed = this.tracker.replace(this.links.segments(view), view.rows, (row, segment) =>
      this.links.explicitUriAt(view, view.offset + row, segment.startCol, segment.endCol)
    );
    this.drawnOffset = offset;
    if (changed || this.layerStale(target)) {
      this.paint(target);
    }
  }

  private revalidate(
    target: LinkUnderlineTarget,
    offset: number,
    rows: readonly GhosttyRenderRow[]
  ): void {
    const scrolled = offset !== this.drawnOffset;
    const changed = this.tracker.advance(
      this.drawnOffset - offset,
      rows,
      scrolled,
      this.relocationUri
    );
    this.drawnOffset = offset;
    if (changed || this.layerStale(target)) {
      this.paint(target);
    }
  }

  private layerStale(target: LinkUnderlineTarget): boolean {
    return this.tracker.size > 0 && (target.linkLayerGeneration ?? 0) !== this.paintedGeneration;
  }

  // drawLinkUnderlines 自带 clearRect + 落笔，同一帧内原子替换，不会出现空白中间帧。
  private paint(target: LinkUnderlineTarget): void {
    this.paintedGeneration = target.linkLayerGeneration ?? 0;
    if (this.tracker.size === 0) {
      target.clearLinkUnderlines();
      return;
    }
    target.drawLinkUnderlines(this.tracker.segments());
  }

  private run(): void {
    const now = performance.now();
    this.deferredSince ??= now;
    const streaming = now - this.host.lastOutputAt() < LINK_QUIET_MS;
    if (streaming && now - this.deferredSince < LINK_OVERLAY_MAX_DEFER_MS) {
      this.task.schedule();
      return;
    }
    this.deferredSince = null;
    this.update(this.host.view().offset);
  }
}
