import { isCodexCommand } from '@vibeterm/shared';
import { pairHeaderClick } from './codex-click';
import type { MouseReportingScanner } from './mouse-reporting-scanner';
import { type MouseSequence, splitMouseSequences } from './mouse-sequence';
import {
  type PaneMouseFlags,
  applyMouseFlags,
  isPlainShellCommand,
  mouseReportAllowed,
} from './pane-mouse-state';

export type PaneMouseQuery = (paneId: string) => Promise<PaneMouseFlags | null>;

export interface PaneMouseLane {
  reporting: MouseReportingScanner;
  mouseQueryInFlight: boolean;
  mouseQueryEpoch: number;
  lastMouseQueryAt: number;
  mouseDropped: number;
  lastMouseDropLogAt: number;
}

export interface PaneMouseGateHost {
  now(): number;
  debug(message: string): void;
  isLive(paneId: string, lane: PaneMouseLane): boolean;
  /** 校准或命令切换后确认 pane 不再要鼠标：清掉已排队的鼠标输入 */
  onDisabled(paneId: string, lane: PaneMouseLane): void;
}

/** 同一 pane 两次标志查询的最小间隔，也是已校准状态的有效期 */
export const MOUSE_QUERY_INTERVAL_MS = 2_000;
const DROP_LOG_INTERVAL_MS = 60_000;

export function mouseLaneFields(): Omit<PaneMouseLane, 'reporting'> {
  return {
    mouseQueryInFlight: false,
    mouseQueryEpoch: 0,
    lastMouseQueryAt: Number.NEGATIVE_INFINITY,
    mouseDropped: 0,
    lastMouseDropLogAt: Number.NEGATIVE_INFINITY,
  };
}

export class PaneMouseGate {
  private query: PaneMouseQuery | null = null;
  private droppedTotal = 0;

  constructor(private readonly host: PaneMouseGateHost) {}

  get mouseReportsDropped(): number {
    return this.droppedTotal;
  }

  setQuery(query: PaneMouseQuery | null): void {
    this.query = query;
  }

  prepare(paneId: string, lane: PaneMouseLane, data: Uint8Array) {
    const reports = splitMouseSequences(data);
    if (!reports) return null;
    const state = lane.reporting.state;
    const items =
      state.codexFallback && state.tracking === 'none' ? pairHeaderClick(data, reports) : reports;
    return items.filter((report) => this.admit(paneId, lane, report));
  }

  stillAllowed(lane: PaneMouseLane, report: MouseSequence): boolean {
    const state = lane.reporting.state;
    if (state.codexFallback && lane.reporting.alternate === false && state.tracking === 'none')
      return false;
    return mouseReportAllowed(state, report, this.query !== null);
  }

  admit(paneId: string, lane: PaneMouseLane, sequence: MouseSequence): boolean {
    const state = lane.reporting.state;
    const verifiedAt = state.known ? state.verifiedAt : null;
    if (verifiedAt === null || this.host.now() - verifiedAt >= MOUSE_QUERY_INTERVAL_MS) {
      this.refresh(paneId, lane);
    }
    if (this.stillAllowed(lane, sequence)) return true;
    this.noteDrop(paneId, lane, sequence);
    return false;
  }

  refresh(paneId: string, lane: PaneMouseLane): void {
    const query = this.query;
    const now = this.host.now();
    if (!query || lane.mouseQueryInFlight) return;
    if (now - lane.lastMouseQueryAt < MOUSE_QUERY_INTERVAL_MS) return;
    const epoch = lane.mouseQueryEpoch;
    lane.mouseQueryInFlight = true;
    lane.lastMouseQueryAt = now;
    const settle = (flags: PaneMouseFlags | null) => {
      lane.mouseQueryInFlight = false;
      if (!flags || !this.host.isLive(paneId, lane) || lane.mouseQueryEpoch !== epoch) return;
      const state = lane.reporting.state;
      const previouslyDisabled = state.tracking === 'none';
      applyMouseFlags(state, flags, this.host.now());
      if (state.tracking === 'none' && (!state.codexFallback || !previouslyDisabled)) {
        this.host.onDisabled(paneId, lane);
      }
    };
    void query(paneId).then(settle, () => settle(null));
  }

  /** 前台命令切换：回到 shell 立即视为关闭，换成其他程序则尽快重新校准 */
  noteCommand(paneId: string, lane: PaneMouseLane, command: string): void {
    const state = lane.reporting.state;
    lane.mouseQueryEpoch += 1;
    if (isPlainShellCommand(command)) {
      state.tracking = 'none';
      state.codexFallback = false;
      state.known = true;
      this.host.onDisabled(paneId, lane);
      return;
    }
    const hadFallback = state.codexFallback;
    state.codexFallback = isCodexCommand(command);
    if (hadFallback && !state.codexFallback && state.tracking === 'none') {
      this.host.onDisabled(paneId, lane);
    }
    state.verifiedAt = null;
    this.refresh(paneId, lane);
  }

  private noteDrop(paneId: string, lane: PaneMouseLane, sequence: MouseSequence): void {
    this.droppedTotal += 1;
    lane.mouseDropped += 1;
    const now = this.host.now();
    if (now - lane.lastMouseDropLogAt < DROP_LOG_INTERVAL_MS) return;
    lane.lastMouseDropLogAt = now;
    const state = lane.reporting.state;
    this.host.debug(
      `[tmux][input-lane] pane=${paneId} mouse_reports_dropped=${lane.mouseDropped} kind=${sequence.kind} tracking=${state.known ? state.tracking : 'unknown'}`
    );
  }
}
