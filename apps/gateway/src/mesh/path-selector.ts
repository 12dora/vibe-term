import type { LinkSession } from '@vibeterm/shared/link';
import { DEFAULT_MESH_ROUTE_MODE, type MeshRouteMode } from '@vibeterm/shared/net';
import { logLine } from './mesh-log';
import { duplicateLoser } from './path-dedupe';
import { initialChoice } from './path-initial-choice';
import {
  PATH_LIVE_DWELL_MS,
  PATH_SWITCH_MIN_SPAN_MS,
  PATH_SWITCH_MIN_WINS,
  candidateBeatsLive,
  comparePathsForInstall,
  isDirectTransport,
  lifecycleOwner,
  nextLanClass,
  transportEligibleForMode,
} from './path-policy';
import type { PeerManagerState } from './peer-manager-state';
import {
  addStandby,
  detachOpenPath,
  isOpenPath,
  openPathsOf,
  peerIdsWithPaths,
} from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import type { MeshRouteModeStore } from './route-mode-store';
import { setSessionRole } from './session-binding';

export type RouteModeHolder = Pick<MeshRouteModeStore, 'get' | 'subscribe'>;

export function defaultRouteModeHolder(): RouteModeHolder {
  return {
    get: () => DEFAULT_MESH_ROUTE_MODE,
    subscribe: () => () => {},
  };
}

/**
 * faster：测得更快且持续；initial：live 尚未测出评分时按初选规则换（A16）；
 * live-lost：live 失效；mode：模式不再允许；dedupe：lifecycle owner 去重退役了 live。
 */
export type PathSwitchReason = 'faster' | 'initial' | 'live-lost' | 'mode' | 'dedupe';

export type PathSelectorPorts = {
  state: PeerManagerState;
  mode: RouteModeHolder;
  /** `prev`：被换下（或刚失去）的那条 live；可续传的长流从它迁到 next（A15）。 */
  onLiveChanged: (
    peerId: string,
    next: LivePeer | null,
    prev: LivePeer | null,
    reason: PathSwitchReason
  ) => void;
  retire: (path: LivePeer, reason: string) => void;
  /** mode=relay 关直连：先发 route-relay 通知（对端不计熔断）再退役。 */
  closeForRelayMode: (path: LivePeer) => void;
  ensurePaths: (peerId: string) => void;
  dialRelay: (peerId: string) => Promise<LinkSession | null>;
  /** 对端报过 multi-path 才做去重 / LAN 级收 standby；旧对端只保持单会话语义。 */
  multiPath: (peerId: string) => boolean;
  /** 吊销 / 不受信的对端不再提新 live（等 onRevoked 整对端拆链）。缺省全信任。 */
  isTrusted?: (peerId: string) => boolean;
};

type Streak = { wins: number; firstAt: number };

type EvalView = {
  peerId: string;
  now: number;
  live: LivePeer | null;
  eligible: LivePeer[];
  paths: LivePeer[];
};

function id8(nodeId: string): string {
  return nodeId.slice(0, 8);
}

function scoreText(path: LivePeer | null, now: number): string {
  if (!path) return 'none';
  return `${path.transport}/${path.rtt.score(now) ?? '-'}`;
}

/** 每对端一个本地选择器：决定本端新出站流走哪条路径。两端各自决定，不需要共识。 */
export class PathSelector {
  private readonly ports: PathSelectorPorts;
  private readonly streaks = new WeakMap<LivePeer, Streak>();
  private readonly lanClass = new Map<string, boolean>();
  private unsub: (() => void) | null;
  private lastMode: MeshRouteMode;
  /** 退役 live 的调用期间生效：嵌套的 evaluate 用它作切换原因（去重 / 模式）。 */
  private retireReason: PathSwitchReason | null = null;

  constructor(ports: PathSelectorPorts) {
    this.ports = ports;
    this.lastMode = ports.mode.get();
    this.unsub = ports.mode.subscribe((mode) => this.onModeChange(mode));
  }

  dispose(): void {
    this.unsub?.();
    this.unsub = null;
    this.lanClass.clear();
  }

  mode(): MeshRouteMode {
    return this.ports.mode.get();
  }

  allowsInboundDirect(): boolean {
    return this.mode() !== 'relay';
  }

  allowsOutboundDirect(_peerId?: string): boolean {
    return this.mode() !== 'relay';
  }

  isLanClass(peerId: string): boolean {
    return this.lanClass.get(peerId) === true;
  }

  forget(peerId: string): void {
    this.lanClass.delete(peerId);
  }

  /** 能承接新流：未退役、未失健康、未被旧对端拒。模式资格另算。 */
  private usable(path: LivePeer, now: number): boolean {
    if (path.retiring || path.finishRetired) return false;
    return !path.rtt.unhealthy() && path.refusedUntil <= now;
  }

  eligible(path: LivePeer, now: number, hasUsableDirect: boolean): boolean {
    if (!this.usable(path, now)) return false;
    return transportEligibleForMode(this.mode(), path.transport, hasUsableDirect);
  }

  /** direct 模式下中继兜底看的是「有没有可用的直连」，失健康 / 被拒的直连不算。 */
  private hasUsableDirect(paths: LivePeer[], now: number): boolean {
    return paths.some((row) => isDirectTransport(row.transport) && this.usable(row, now));
  }

  /** `lost`：刚失去的 live（已摘下），只用于切换日志的 from 与离线通知。 */
  evaluate(peerId: string, lost?: LivePeer): void {
    if (this.ports.isTrusted && !this.ports.isTrusted(peerId)) return;
    const now = this.now();
    const paths = openPathsOf(this.ports.state, peerId);
    const hasDirect = this.hasUsableDirect(paths, now);
    const eligible = paths.filter((row) => this.eligible(row, now, hasDirect));
    const live = this.ports.state.live.get(peerId) ?? null;
    if (!live || !eligible.includes(live)) {
      this.replaceLive({ peerId, now, live, eligible, paths }, lost ?? null);
    } else if (live.rtt.score(now) == null) {
      // 旧对端（无 multi-path）把它开的新 session 当候选持有，未测量时不抢着换 live。
      if (this.ports.multiPath(peerId)) this.considerInitial(peerId, live, eligible, now);
    } else this.considerFaster(peerId, live, eligible, now);
    this.maintainLifecycle(peerId, now);
  }

  private replaceLive(view: EvalView, lost: LivePeer | null): void {
    const { peerId, live, eligible, paths, now } = view;
    const hasDirect = this.hasUsableDirect(paths, now);
    const modeOk = (row: LivePeer) =>
      transportEligibleForMode(this.mode(), row.transport, hasDirect);
    const fallback = live ? [] : paths.filter((row) => !row.retiring && modeOk(row));
    const next = this.bestOf(eligible, live) ?? this.bestOf(fallback, live);
    if (!next) {
      if (!live && lost) this.ports.onLiveChanged(peerId, null, lost, 'live-lost');
      return;
    }
    const reason: PathSwitchReason =
      this.retireReason ?? (live && !modeOk(live) ? 'mode' : 'live-lost');
    this.switchTo(peerId, next, live, reason, live ?? lost);
  }

  private bestOf(rows: LivePeer[], exclude: LivePeer | null): LivePeer | undefined {
    const now = this.now();
    const view = (row: LivePeer) => ({ transport: row.transport, score: row.rtt.score(now) });
    return rows
      .filter((row) => row !== exclude)
      .sort((a, b) => comparePathsForInstall(view(a), view(b)))[0];
  }

  /** A16：live 还没测出评分时不讲驻留与连胜，每次评估都按 initialChoice 的全序重做初选。 */
  private considerInitial(peerId: string, live: LivePeer, eligible: LivePeer[], now: number): void {
    const best = initialChoice(live, eligible, now);
    if (best !== live) this.switchTo(peerId, best, live, 'initial');
  }

  private considerFaster(peerId: string, live: LivePeer, eligible: LivePeer[], now: number): void {
    const liveScore = live.rtt.score(now);
    const qualifying: LivePeer[] = [];
    for (const row of eligible) {
      if (row === live) continue;
      if (!candidateBeatsLive(row.rtt.score(now), liveScore)) {
        this.streaks.delete(row);
        continue;
      }
      const streak = this.streaks.get(row) ?? { wins: 0, firstAt: now };
      streak.wins += 1;
      this.streaks.set(row, streak);
      if (streak.wins >= PATH_SWITCH_MIN_WINS && now - streak.firstAt >= PATH_SWITCH_MIN_SPAN_MS) {
        qualifying.push(row);
      }
    }
    if (qualifying.length === 0 || now - live.liveSinceAt < PATH_LIVE_DWELL_MS) return;
    const view = (row: LivePeer) => ({ transport: row.transport, score: row.rtt.score(now) });
    qualifying.sort((a, b) => comparePathsForInstall(view(a), view(b)));
    this.switchTo(peerId, qualifying[0] as LivePeer, live, 'faster');
  }

  private switchTo(
    peerId: string,
    next: LivePeer,
    prev: LivePeer | null,
    reason: PathSwitchReason,
    from: LivePeer | null = prev
  ): void {
    const { state } = this.ports;
    const now = this.now();
    detachOpenPath(state, next);
    if (prev && state.live.get(peerId) === prev) state.live.delete(peerId);
    if (prev && !prev.retiring && !prev.finishRetired) {
      addStandby(state, prev);
      setSessionRole(prev.session, 'standby');
    }
    state.live.set(peerId, next);
    next.role = 'live';
    next.liveSinceAt = now;
    setSessionRole(next.session, 'live');
    this.streaks.delete(next);
    if (prev) this.streaks.delete(prev);
    if (from) {
      const was = scoreText(from, now);
      const to = scoreText(next, now);
      logLine('[mesh][path]', `switch peer=${id8(peerId)} from=${was} to=${to} reason=${reason}`);
    }
    this.ports.onLiveChanged(peerId, next, from, reason);
  }

  /** owner 去重同传输重复路径；live 进入局域网级时收掉 standby；relay 模式收掉直连。 */
  private maintainLifecycle(peerId: string, now: number): void {
    const { state } = this.ports;
    const live = state.live.get(peerId);
    if (!live) {
      this.lanClass.delete(peerId);
      return;
    }
    const lan = nextLanClass(this.isLanClass(peerId), live.rtt.score(now));
    this.lanClass.set(peerId, lan);
    if (this.mode() === 'relay' && live?.transport === 'relay') this.closeDirectForRelay(peerId);
    if (!lifecycleOwner(state.identity.nodeId, peerId) || !this.ports.multiPath(peerId)) return;
    const loser = duplicateLoser(openPathsOf(state, peerId), state.identity.nodeId, now);
    if (loser) this.retirePath(peerId, loser);
    if (!lan) return;
    for (const row of [...(state.standby.get(peerId) ?? [])]) this.ports.retire(row, 'replaced');
  }

  /** 退役（排空）去重输家；若它是 live，退役触发的改选按统一规则挑新 live，原因记 dedupe。 */
  private retirePath(peerId: string, loser: LivePeer): void {
    if (!isOpenPath(this.ports.state, loser)) return;
    this.withRetireReason('dedupe', () => this.ports.retire(loser, 'replaced'));
  }

  private closeDirectForRelay(peerId: string): void {
    for (const row of openPathsOf(this.ports.state, peerId)) {
      if (!isDirectTransport(row.transport)) continue;
      this.withRetireReason('mode', () => this.ports.closeForRelayMode(row));
    }
  }

  private withRetireReason(reason: PathSwitchReason, fn: () => void): void {
    const prev = this.retireReason;
    this.retireReason = reason;
    try {
      fn();
    } finally {
      this.retireReason = prev;
    }
  }

  /** 用户取链时 relay 模式下 live 还是直连：先补一条中继再切。 */
  async ensureLiveForMode(live: LivePeer): Promise<LinkSession | null> {
    if (this.mode() !== 'relay' || !isDirectTransport(live.transport)) return null;
    this.evaluate(live.peerNodeId);
    const now = this.ports.state.live.get(live.peerNodeId);
    if (now && now.transport === 'relay') return now.session;
    await this.ports.dialRelay(live.peerNodeId);
    this.evaluate(live.peerNodeId);
    return this.ports.state.live.get(live.peerNodeId)?.session ?? null;
  }

  private onModeChange(mode: MeshRouteMode): void {
    const prev = this.lastMode;
    this.lastMode = mode;
    if (mode === prev) return;
    for (const peerId of peerIdsWithPaths(this.ports.state)) {
      this.evaluate(peerId);
      this.ports.ensurePaths(peerId);
    }
  }

  private now(): number {
    return this.ports.state.scheduler.now();
  }
}
