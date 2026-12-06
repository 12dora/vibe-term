import type { LinkSession } from '@vibeterm/shared/link';
import type { MeshRouteMode } from '@vibeterm/shared/net';
import {
  PATH_DIAL_BACKOFF_CAP_MS,
  PATH_DIAL_MAX_INFLIGHT,
  isDirectTransport,
  pathDialBackoffMs,
  pathSwitchMarginMs,
  transportsToMaintain,
} from './path-policy';
import { PEER_IDLE_MS, type PeerManagerState } from './peer-manager-state';
import { openPathOfTransport, openPathsOf, peerStreamCount } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import type { PeerTransportKind } from './types';

export type PathMaintainerPorts = {
  state: PeerManagerState;
  mode: () => MeshRouteMode;
  isTrusted: (peerId: string) => boolean;
  isPaused: (peerId: string) => boolean;
  isLanClass: (peerId: string) => boolean;
  /** 对端报过 multi-path；旧对端只保持单会话，不补 standby。 */
  multiPath: (peerId: string) => boolean;
  canDial: (peerId: string, transport: PeerTransportKind) => boolean;
  /**
   * 单传输后台拨号原语：成功的 session 已经 registerPath，返回 null 表示没拨成。
   * `secondRelay`：已有中继路径时照样再拨一条（选中的中继换了）。
   */
  dial: (
    peerId: string,
    transport: PeerTransportKind,
    opts?: { secondRelay?: boolean }
  ) => Promise<LinkSession | null>;
};

type DialBackoff = { failures: number; nextAt: number };

export type EnsurePathsOpts = {
  /** 只补这一种传输（DC 掉线重试、模式切换补中继）。 */
  only?: PeerTransportKind;
  /**
   * 跳过活跃 / 局域网级 / multi-path 门（模式要求、DC 掉线重试、熔断探测到期、手动探测）。
   * 周期性维持 standby 不带 force：旧对端（无 multi-path）不补 standby。
   */
  force?: boolean;
};

function choiceBeatsScore(estimateMs: number, score: number | null): boolean {
  return score != null && estimateMs + pathSwitchMarginMs(score) < score;
}

function keyOf(peerId: string, transport: PeerTransportKind): string {
  return `${peerId}|${transport}`;
}

/**
 * ensurePaths：活跃对端每种（模式允许的）传输保持一条打开的路径。
 * 每 15 s 扫描一次；同 (对端, 传输) 单飞，失败按传输退避；拨成的 session 一律经 registerPath 进 standby。
 */
export class PathMaintainer {
  private readonly ports: PathMaintainerPorts;
  private readonly inflight = new Map<string, Promise<LinkSession | null>>();
  private readonly backoff = new Map<string, DialBackoff>();
  /** 每对端代际：forget 之后在途拨号的结果不再写退避。 */
  private readonly generation = new Map<string, number>();
  /** 选中的中继换了时，同一 URL 只补拨一次（直到退避上限过去）。 */
  private readonly relaySwitchTried = new Map<string, { url: string; at: number }>();
  private running = 0;
  private disposed = false;

  constructor(ports: PathMaintainerPorts) {
    this.ports = ports;
  }

  hasInflight(peerId: string, transport?: PeerTransportKind): boolean {
    if (transport) return this.inflight.has(keyOf(peerId, transport));
    for (const key of this.inflight.keys()) if (key.startsWith(`${peerId}|`)) return true;
    return false;
  }

  forget(peerId: string): void {
    for (const key of [...this.backoff.keys()]) {
      if (key.startsWith(`${peerId}|`)) this.backoff.delete(key);
    }
    this.relaySwitchTried.delete(peerId);
    this.generation.set(peerId, (this.generation.get(peerId) ?? 0) + 1);
  }

  dispose(): void {
    this.disposed = true;
    this.backoff.clear();
    this.relaySwitchTried.clear();
    for (const peerId of [...this.generation.keys()]) this.forget(peerId);
  }

  scanAll(): void {
    for (const peerId of [...this.ports.state.live.keys()]) this.ensurePaths(peerId);
  }

  /** 对端在近 PEER_IDLE_MS 内开过用户流（或现在就有）。 */
  isActive(peerId: string): boolean {
    const { state } = this.ports;
    if (peerStreamCount(state, peerId) > 0) return true;
    const at = state.peerActivity.get(peerId)?.streamAt;
    return at != null && state.scheduler.now() - at < PEER_IDLE_MS;
  }

  ensurePaths(peerId: string, opts: EnsurePathsOpts = {}): void {
    if (!this.peerAllowed(peerId, opts.force === true)) return;
    const hasDirect = openPathsOf(this.ports.state, peerId).some((row) =>
      isDirectTransport(row.transport)
    );
    for (const transport of transportsToMaintain(this.ports.mode(), hasDirect)) {
      if (opts.only && transport !== opts.only) continue;
      this.maybeDial(peerId, transport, opts.force === true);
    }
  }

  private peerAllowed(peerId: string, force: boolean): boolean {
    const { state } = this.ports;
    if (state.stopped || !this.ports.isTrusted(peerId) || this.ports.isPaused(peerId)) return false;
    if (!state.live.get(peerId)) return false;
    if (force) return true;
    if (!this.ports.multiPath(peerId)) return false;
    return this.isActive(peerId) && !this.ports.isLanClass(peerId);
  }

  private maybeDial(peerId: string, transport: PeerTransportKind, force: boolean): void {
    const key = keyOf(peerId, transport);
    const existing = openPathOfTransport(this.ports.state, peerId, transport);
    const relayUrl = existing && !force ? this.betterRelayUrl(peerId, existing) : null;
    if (existing && !relayUrl) return;
    if (!this.dialAllowed(key, peerId, transport, force)) return;
    if (relayUrl) {
      this.relaySwitchTried.set(peerId, { url: relayUrl, at: this.ports.state.scheduler.now() });
    }
    void this.startDial(peerId, transport, relayUrl != null).catch(() => undefined);
  }

  /** 单飞、并发上限、退避与传输级门（熔断 / 模式）。 */
  private dialAllowed(
    key: string,
    peerId: string,
    transport: PeerTransportKind,
    force: boolean
  ): boolean {
    if (this.inflight.has(key)) return false;
    if (!force && this.running >= PATH_DIAL_MAX_INFLIGHT) return false;
    const gate = this.backoff.get(key);
    if (!force && gate && this.ports.state.scheduler.now() < gate.nextAt) return false;
    return this.ports.canDial(peerId, transport);
  }

  /**
   * A7：选中的中继（rtt(self,R)+rtt(peer,R) 最小）换了，且估分比现有中继路径的实测评分快出 margin：
   * 返回新中继 URL，再拨一条，经新中继的路径与旧的由 D5 去重留优。同一 URL 在退避上限内只试一次。
   * 只读：真正发起拨号时才记 relaySwitchTried。
   */
  private betterRelayUrl(peerId: string, existing: LivePeer): string | null {
    if (existing.transport !== 'relay') return null;
    const presence = this.ports.state.relayPresence;
    const choice = presence?.chooseRelay(peerId);
    const current = existing.viaRelay ?? presence?.primaryUrl() ?? null;
    if (choice?.scoreMs == null || choice.url === current || !current) return null;
    const now = this.ports.state.scheduler.now();
    if (!choiceBeatsScore(choice.scoreMs, existing.rtt.score(now))) return null;
    return this.recentlyTried(peerId, choice.url, now) ? null : choice.url;
  }

  private recentlyTried(peerId: string, url: string, now: number): boolean {
    const tried = this.relaySwitchTried.get(peerId);
    return tried != null && tried.url === url && now - tried.at < PATH_DIAL_BACKOFF_CAP_MS;
  }

  private startDial(
    peerId: string,
    transport: PeerTransportKind,
    secondRelay = false
  ): Promise<LinkSession | null> {
    const key = keyOf(peerId, transport);
    const gen = this.generation.get(peerId) ?? 0;
    const note = (ok: boolean) => {
      if (!this.disposed && (this.generation.get(peerId) ?? 0) === gen) this.noteResult(key, ok);
    };
    this.running += 1;
    const work = this.ports.dial(peerId, transport, secondRelay ? { secondRelay } : undefined).then(
      (session) => {
        note(session != null);
        return session;
      },
      (err: unknown) => {
        note(false);
        throw err;
      }
    );
    this.inflight.set(key, work);
    const done = () => {
      this.running = Math.max(0, this.running - 1);
      if (this.inflight.get(key) === work) this.inflight.delete(key);
    };
    work.then(done, done);
    return work;
  }

  private noteResult(key: string, ok: boolean): void {
    if (ok) {
      this.backoff.delete(key);
      return;
    }
    const failures = (this.backoff.get(key)?.failures ?? 0) + 1;
    const nextAt = this.ports.state.scheduler.now() + pathDialBackoffMs(failures);
    this.backoff.set(key, { failures, nextAt });
  }
}
