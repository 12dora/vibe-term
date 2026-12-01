import type { LinkSession } from '@vibeterm/shared/link';
import { isNodePaused } from './node-pause';
import { winningDialInitiator } from './peer-direct-attempt';
import { decideWsRecheck, nextWsRecheckBackoffMs, wsRecheckEnabled } from './ws-recheck-policy';

export type WsRecheckLive = {
  peerNodeId: string;
  transport: string;
  session: LinkSession;
  retiring: boolean;
  rttMs?: number | null;
  rttSamples?: number;
  linkSinceAt?: number;
};

export type WsRecheckPorts = {
  now: () => number;
  selfId: () => string;
  live: (nodeId: string) => WsRecheckLive | undefined;
  mode: () => string;
  isDegraded: (nodeId: string) => boolean;
  hasWsEndpoints: (nodeId: string) => boolean;
  /** 该对端还有别的拨号 / 升级 / 重掷 / 候选测量在途。 */
  busy: (nodeId: string) => boolean;
  /** 只拨 ws-secure，绕过 dial() 的 rank 地板；结果由路由层的 recheck 候选结算。 */
  dial: (nodeId: string) => Promise<unknown>;
};

type RecheckRecord = {
  session: LinkSession;
  backoffMs: number | null;
  nextAt: number;
};

/**
 * live DC 回头复测 ws-secure 的调度：每对端至多一次在途；每次起拨即按「被拒」预先排好下一次，
 * 装上后 live 换了 session，记录随之重置，所以不需要结果回调。
 */
export class WsRecheckScheduler {
  private readonly records = new Map<string, RecheckRecord>();
  private readonly inflight = new Set<string>();

  constructor(private readonly ports: WsRecheckPorts) {}

  maybeRecheck(nodeId: string): boolean {
    if (!wsRecheckEnabled()) return false;
    const live = this.ports.live(nodeId);
    if (!live) {
      this.records.delete(nodeId);
      return false;
    }
    const rec = this.recordFor(nodeId, live.session);
    const now = this.ports.now();
    const decision = decideWsRecheck({
      mode: this.ports.mode(),
      degraded: this.ports.isDegraded(nodeId),
      paused: isNodePaused(nodeId),
      transport: live.transport,
      retiring: live.retiring,
      rttMs: live.rttMs ?? null,
      samples: live.rttSamples ?? 0,
      linkAgeMs: live.linkSinceAt == null ? 0 : now - live.linkSinceAt,
      hasWsEndpoints: this.ports.hasWsEndpoints(nodeId),
      isInitiator: winningDialInitiator(this.ports.selfId(), nodeId) === this.ports.selfId(),
      busy: this.inflight.has(nodeId) || this.ports.busy(nodeId),
      now,
      nextAt: rec.nextAt,
    });
    if (!decision.recheck) return false;
    rec.backoffMs = nextWsRecheckBackoffMs(rec.backoffMs);
    rec.nextAt = now + rec.backoffMs;
    this.inflight.add(nodeId);
    void this.ports
      .dial(nodeId)
      .catch(() => undefined)
      .finally(() => this.inflight.delete(nodeId));
    return true;
  }

  backoffOf(nodeId: string): number | null {
    return this.records.get(nodeId)?.backoffMs ?? null;
  }

  dispose(): void {
    this.records.clear();
    this.inflight.clear();
  }

  private recordFor(nodeId: string, session: LinkSession): RecheckRecord {
    const existing = this.records.get(nodeId);
    if (existing?.session === session) return existing;
    const fresh = { session, backoffMs: null, nextAt: 0 };
    this.records.set(nodeId, fresh);
    return fresh;
  }
}
