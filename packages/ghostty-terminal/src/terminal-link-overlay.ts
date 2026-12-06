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
};

export type LinkOverlayHost = {
  target(): LinkUnderlineTarget | null;
  view(): LinkViewState;
  lastOutputAt(): number;
};

// 链接的两类工作都避开输出流：OSC 8 预热只在指针悬停期间随帧做，正则检测 + 下划线只在输出静默后做。
export class TerminalLinkOverlay {
  readonly task = new ThrottledTask(LINK_OVERLAY_THROTTLE_MS, () => {
    this.run();
  });
  private deferredSince = 0;
  private hoverUntil = 0;
  private drawnOffset = -1;
  private readonly drawnRows = new Set<number>();

  constructor(
    private readonly links: TerminalLinkResolver,
    private readonly host: LinkOverlayHost
  ) {}

  noteHover(now = performance.now()): void {
    this.hoverUntil = now + LINK_HOVER_WINDOW_MS;
  }

  // renderNow 取完行之后、任何外部回调之前调用（此刻内核与 renderedRows 一致）。
  afterRows(view: LinkViewState, now = performance.now()): void {
    if (now < this.hoverUntil) {
      this.links.warm(view);
    }
  }

  // 滚动后旧下划线位置立刻失效；输出改写了带下划线的行同理。先清空避免错位残影，再等静默后重算。
  afterRender(offset: number, rows: readonly GhosttyRenderRow[]): void {
    const target = this.host.target();
    if (target && this.drawnOffset !== -1) {
      const moved = this.drawnOffset !== offset;
      if (moved || rows.some((row) => row.dirty && this.drawnRows.has(row.y))) {
        this.clear(target);
      }
    }
    this.task.schedule();
  }

  schedule(): void {
    this.task.schedule();
  }

  cancel(): void {
    this.task.cancel();
    this.deferredSince = 0;
  }

  update(offset: number): void {
    const target = this.host.target();
    if (!target) {
      return;
    }
    const view = this.host.view();
    this.links.warm(view);
    const segments = this.links.segments(view);
    this.drawnOffset = offset;
    this.drawnRows.clear();
    for (const segment of segments) {
      this.drawnRows.add(segment.row);
    }
    target.drawLinkUnderlines(segments);
  }

  private clear(target: LinkUnderlineTarget): void {
    this.drawnOffset = -1;
    this.drawnRows.clear();
    target.clearLinkUnderlines();
  }

  private run(): void {
    const now = performance.now();
    if (this.deferredSince === 0) {
      this.deferredSince = now;
    }
    const streaming = now - this.host.lastOutputAt() < LINK_QUIET_MS;
    if (streaming && now - this.deferredSince < LINK_OVERLAY_MAX_DEFER_MS) {
      this.task.schedule();
      return;
    }
    this.deferredSince = 0;
    this.update(this.host.view().offset);
  }
}
