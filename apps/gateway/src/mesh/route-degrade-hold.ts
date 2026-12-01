import type { LinkSession } from '@vibeterm/shared/link';
import { encodeJsonBytes } from './ctl';
import { markLiveDcProven } from './peer-dc-proof';
import { winningDialInitiator } from './peer-direct-attempt';
import {
  PEER_PING_INTERVAL_MS,
  comparePeerTransport,
  measurePingRttMs,
  missedPongExceeded,
  parseEchoedSentAt,
} from './peer-manager-state';
import { maybeRetireOptimisation } from './peer-optimisation-retire';
import { parseOpenPayload } from './peer-protocol';
import type { LivePeer } from './peer-reconnect-wake';
import { quiet } from './peer-ws-race';
import { signalRoutePromoted } from './pending-measure-hold';
import { adoptSessionRtcUnsub, closeRouteSession, releaseHeldRtcUnsub } from './route-decline';
import type { TrackIntercept, TrackInterceptInput } from './route-degrade';
import {
  type CandidateOffer,
  type DirectCandidate,
  type DirectTransport,
  type HoldHost,
  type HoldKind,
  adoptRemotePromoteBackoff,
  armPromoteBackoff,
  candidatePasses,
  createCandidate,
  followerTimeoutMs,
  installOffer,
  isSingleDeciderKind,
  liveMovedSinceHold,
  measuresOverTime,
  noteMeasuredProof,
  offerAsTrack,
  pickBestCandidate,
  promoteCoolingLeftMs,
  rememberCandidateMeta,
  rememberOfferMeta,
  resetPromoteBackoff,
  settleRefMs,
  strictPasses,
} from './route-hold-candidate';
import {
  type FollowerInstallVia,
  logCandidateInstalled,
  logCandidateRejectVsLive,
  logFollowerInstall,
  logPromoteReject,
  logRecheckReject,
} from './route-hold-log';
import { CandidateTable } from './route-hold-table';
import { dcPromoteMeasureTimeoutMs, isDirectTransport } from './route-policy';
import { claimSession, onRoutePromoted, touchSession } from './session-binding';
import { wsRecheckEnabled } from './ws-recheck-policy';

export type { CandidateOffer, HoldHost, HoldKind } from './route-hold-candidate';

/** recheck 被拒只关候选，不向对端发 DC 冷却。 */
const RECHECK_REJECT_REASON = 'route-recheck-reject';
/** follower 等不到 leader 的结论：只关候选，live 不动。 */
const FOLLOWER_TIMEOUT_REASON = 'follower-timeout';

/** 每对端按 transport 各持有至多一个直连候选，彼此独立测量。 */
export class CandidateHold extends CandidateTable {
  /** degraded 候选已有一个被拒、另一个还在测：等最后一个结束再挂一次降级退避。 */
  private readonly pendingArm = new Set<string>();
  private readonly unsubPromoted: () => void;

  constructor(private readonly host: HoldHost) {
    super();
    this.unsubPromoted = onRoutePromoted((_peerId, session) => this.onLeaderPromoted(session));
  }

  dispose(): void {
    this.unsubPromoted();
    for (const peerId of this.ids()) this.drop(peerId, 'stopped');
  }

  intercept(input: TrackInterceptInput): TrackIntercept {
    if (!isDirectTransport(input.transport)) return { action: 'continue' };
    touchSession(input.session);
    this.host.watchMeasure(input.session, input.peerNodeId);
    if (!this.host.allowsInboundDirect()) return { action: 'reject', reason: 'route-relay' };
    if (this.host.mode() !== 'auto') return { action: 'continue' };
    const kind = this.kindForTrack(input);
    if (kind === 'continue') return { action: 'continue' };
    if (kind === 'backoff') {
      const retryAfterMs = Math.max(1, this.promoteCoolingMs(input.peerNodeId));
      return { action: 'reject', reason: 'dc-promote-backoff', retryAfterMs };
    }
    this.hold(input, kind);
    return { action: 'hold' };
  }

  offer(input: CandidateOffer): 'held' | 'installed' | 'rejected' {
    rememberOfferMeta(input);
    touchSession(input.session);
    this.host.watchMeasure(input.session, input.peerNodeId);
    if (!this.host.allowsInboundDirect()) {
      this.end(input.session, input.peerNodeId, 'route-relay', input.rtcEpoch);
      return 'rejected';
    }
    const live = this.host.live(input.peerNodeId);
    if (!live || live.session === input.session) return installOffer(this.host, input);
    const kind = this.kindForOffer(live, input.transport);
    if (kind === 'install') return installOffer(this.host, input);
    if (kind === 'backoff') {
      const retryAfterMs = Math.max(1, this.promoteCoolingMs(live.peerNodeId));
      this.end(input.session, input.peerNodeId, 'dc-promote-backoff', input.rtcEpoch, retryAfterMs);
      return 'rejected';
    }
    if (kind === 'reject') {
      this.end(input.session, input.peerNodeId, 'route-measure-reject', input.rtcEpoch);
      return 'rejected';
    }
    this.hold(offerAsTrack(input, live), kind);
    return 'held';
  }

  /** 样本来自候选 session 的 pong；给了 session 就按 session 找，否则落到最近持有的候选。 */
  noteSample(peerId: string, sampleMs: number, session?: LinkSession): void {
    const list = this.held(peerId);
    const candidate = session ? list.find((row) => row.session === session) : list[list.length - 1];
    if (candidate) this.addSample(candidate, sampleMs);
  }

  drop(peerId: string, reason: string): void {
    this.pendingArm.delete(peerId);
    for (const candidate of this.held(peerId)) this.dropOne(candidate, reason);
  }

  /** live 掉了、或模式切到 direct：装上最好的持有候选，其余关掉。 */
  promoteNow(peerId: string): void {
    const list = this.held(peerId);
    const best = pickBestCandidate(list);
    if (!best) return;
    for (const other of list) if (other !== best) this.dropOne(other, 'replaced-candidate');
    this.pendingArm.delete(peerId);
    this.detach(best);
    if (best.follower) logFollowerInstall(best, 'live-lost');
    this.accept(best, this.host.live(peerId), null, best.baselineRelayMs);
  }

  /** 切到 direct：比 live 档位低的候选（live DC 时的 ws recheck）直接关掉，其余立刻装上。 */
  promoteForDirectMode(peerId: string): void {
    const live = this.host.live(peerId);
    for (const candidate of this.held(peerId)) {
      if (!live || comparePeerTransport(candidate.transport, live.transport) >= 0) continue;
      this.dropOne(candidate, 'route-mode');
    }
    this.promoteNow(peerId);
  }

  /** DC 晋升退避（相对当前 live transport）还剩多少毫秒；0 表示不在退避。 */
  promoteCoolingMs(peerId: string): number {
    const live = this.host.live(peerId);
    if (!live) return 0;
    return promoteCoolingLeftMs(this.host.recordOf(peerId), this.host.now(), live.transport);
  }

  private kindForTrack(input: TrackInterceptInput): HoldKind | 'continue' | 'backoff' {
    const prev = input.prev;
    if (this.host.isDegraded(input.peerNodeId)) {
      return prev?.transport === 'relay' ? 'degraded' : 'continue';
    }
    if (!prev || prev.session === input.session || prev.rttMs == null) return 'continue';
    if (input.transport === 'ws-secure') return recheckKind(prev);
    if (prev.transport === 'dc') return 'continue';
    if (this.cooling(input.peerNodeId, prev.transport)) return 'backoff';
    return prev.transport === 'ws-secure' ? 'promote-ws' : 'promote';
  }

  private kindForOffer(
    live: LivePeer,
    transport: DirectTransport
  ): HoldKind | 'install' | 'reject' | 'backoff' {
    if (this.host.mode() !== 'auto') return 'install';
    if (this.host.isDegraded(live.peerNodeId) && live.transport === 'relay') return 'degraded';
    if (live.rttMs == null) return 'install';
    const promoteWs = transport === 'dc' && live.transport === 'ws-secure';
    if (!promoteWs && isDirectTransport(live.transport)) return 'reroll';
    if (this.cooling(live.peerNodeId, live.transport)) return 'backoff';
    return promoteWs ? 'promote-ws' : 'promote';
  }

  private cooling(peerId: string, liveTransport: string): boolean {
    return promoteCoolingLeftMs(this.host.recordOf(peerId), this.host.now(), liveTransport) > 0;
  }

  private leads(peerId: string): boolean {
    const self = this.host.selfId();
    return winningDialInitiator(self, peerId) === self;
  }

  private hold(input: TrackInterceptInput, kind: HoldKind): void {
    if (!isDirectTransport(input.transport)) return;
    const same = this.heldOf(input.peerNodeId, input.transport);
    if (same) this.dropOne(same, 'replaced-candidate');
    const follower = isSingleDeciderKind(kind) && !this.leads(input.peerNodeId);
    const candidate = createCandidate(input, kind, this.baseline(input, kind), follower);
    this.put(candidate);
    claimSession(input.session, {
      role: 'candidate',
      peerId: input.peerNodeId,
      owner: candidate,
      queueStreams: candidate.queueStreams,
      onCtl: (bytes) => this.onCtl(candidate, bytes),
      ...(follower ? { onLeaderProof: () => this.installFollower(candidate, 'proof') } : {}),
    });
    // 认领时重放的 route-promoted / 装上证据 / route-close 可能已同步结算了它。
    if (!this.isCurrent(candidate)) return;
    this.armPing(candidate);
    void input.session.closed.then(() => this.onClosed(candidate));
  }

  private baseline(input: TrackInterceptInput, kind: HoldKind): number | null {
    if (kind === 'degraded') return this.host.relayMs(input.peerNodeId, input.prev);
    return input.prev?.rttMs ?? null;
  }

  /** 对端已拒（link.route-close）：本端摘掉并关掉，不回发拒绝，之后也不再装。 */
  private dropRemoteClosed(candidate: DirectCandidate, reason: string): void {
    this.detach(candidate);
    releaseHeldRtcUnsub(candidate.session);
    quiet(() => candidate.session.close(reason));
    this.onLeft(candidate.peerId);
  }

  private dropOne(candidate: DirectCandidate, reason: string): void {
    if (!this.isCurrent(candidate)) return;
    this.detach(candidate);
    this.end(candidate.session, candidate.peerId, reason, candidate.rtcEpoch);
  }

  /** 候选非正常结束（对端关、丢 pong）后，若它是最后一个 degraded 候选，补挂被推迟的退避。 */
  private onLeft(peerId: string): void {
    if (this.hasDegraded(peerId) || !this.pendingArm.delete(peerId)) return;
    this.host.armDegradedBackoff(peerId);
  }

  private armPing(candidate: DirectCandidate): void {
    if (candidate.follower) {
      this.armTimer(candidate, followerTimeoutMs(candidate.kind), () => {
        this.dropOne(candidate, FOLLOWER_TIMEOUT_REASON);
        this.onLeft(candidate.peerId);
      });
      return;
    }
    const send = () => this.sendPing(candidate);
    send();
    if (measuresOverTime(candidate.kind)) {
      candidate.pingTimer = this.host.scheduler.interval(send, PEER_PING_INTERVAL_MS);
      return;
    }
    this.armTimer(candidate, dcPromoteMeasureTimeoutMs(), () => {
      if (candidate.samples.length === 0) this.finish(candidate, null);
    });
  }

  private armTimer(candidate: DirectCandidate, ms: number, fire: () => void): void {
    const abort = new AbortController();
    candidate.abort = abort;
    void this.host.scheduler.sleep(ms, abort.signal).then(
      () => {
        if (this.isCurrent(candidate)) fire();
      },
      () => undefined
    );
  }

  /** follower：leader 发来 route-promoted，或候选上出现 leader 已装上的证据。 */
  private installFollower(candidate: DirectCandidate, via: FollowerInstallVia): void {
    if (!this.isCurrent(candidate)) return;
    this.detach(candidate);
    logFollowerInstall(candidate, via);
    this.accept(candidate, this.host.live(candidate.peerId), null, candidate.baselineRelayMs);
  }

  private onLeaderPromoted(session: LinkSession): void {
    const candidate = this.findFollower(session);
    if (candidate) this.installFollower(candidate, 'leader');
  }

  private sendPing(candidate: DirectCandidate): void {
    if (!this.isCurrent(candidate)) return;
    const overTime = measuresOverTime(candidate.kind);
    if (overTime && missedPongExceeded(candidate.missedPongs, null)) {
      this.dropOne(candidate, 'missed-pong');
      this.onLeft(candidate.peerId);
      return;
    }
    if (overTime) candidate.missedPongs += 1;
    candidate.pingSentAt = performance.now();
    quiet(() =>
      candidate.session.ctl.send(encodeJsonBytes({ t: 'ping', sentAt: candidate.pingSentAt }))
    );
  }

  private onCtl(candidate: DirectCandidate, bytes: Uint8Array): void {
    if (!this.isCurrent(candidate)) return;
    const msg = parseOpenPayload(bytes);
    if (msg?.t === 'link.route-close') {
      const liveTransport = this.host.live(candidate.peerId)?.transport ?? candidate.fromTransport;
      const rec = this.host.recordOf(candidate.peerId);
      adoptRemotePromoteBackoff(rec, this.host.now(), liveTransport, msg);
      this.dropRemoteClosed(candidate, routeCloseReason(msg));
      return;
    }
    if (!msg || msg.t !== 'pong') return;
    const sample = measurePingRttMs(
      performance.now(),
      parseEchoedSentAt(msg.sentAt),
      candidate.pingSentAt
    );
    candidate.pingSentAt = null;
    candidate.missedPongs = 0;
    if (sample == null) return;
    this.addSample(candidate, sample);
  }

  private addSample(candidate: DirectCandidate, sampleMs: number): void {
    if (!this.isCurrent(candidate)) return;
    const ms = Math.max(0, Math.round(sampleMs));
    candidate.samples.push(ms);
    this.host.recordPathRtt?.(candidate.peerId, candidate.transport, ms);
    if (candidate.samples.length < candidate.samplesNeeded) return;
    this.finish(candidate, Math.max(...candidate.samples));
  }

  private onClosed(candidate: DirectCandidate): void {
    if (!this.isCurrent(candidate)) return;
    this.detach(candidate);
    releaseHeldRtcUnsub(candidate.session);
    this.onLeft(candidate.peerId);
  }

  private finish(candidate: DirectCandidate, directMs: number | null): void {
    if (!this.isCurrent(candidate)) return;
    this.detach(candidate);
    const live = this.host.live(candidate.peerId);
    if (liveMovedSinceHold(candidate, live)) {
      this.settleMoved(candidate, live, directMs);
      return;
    }
    const refMs = settleRefMs(this.host, candidate, live);
    if (!candidatePasses(candidate, directMs, refMs)) {
      this.reject(candidate, directMs, refMs);
      return;
    }
    this.accept(candidate, live, directMs, refMs);
  }

  /** 对照当前 live 结算：直连 / 降级中继走严格门；未降级中继或没有 live 直接装上。 */
  private settleMoved(
    candidate: DirectCandidate,
    live: LivePeer | undefined,
    directMs: number | null
  ): void {
    candidate.versusDirect = true;
    if (!live) {
      this.accept(candidate, undefined, directMs, null);
      return;
    }
    candidate.fromTransport = live.transport;
    const strict = isDirectTransport(live.transport) || this.host.isDegraded(candidate.peerId);
    if (!strict) {
      this.accept(candidate, live, directMs, live.rttMs);
      return;
    }
    const refMs = isDirectTransport(live.transport)
      ? live.rttMs
      : this.host.relayMs(candidate.peerId, live);
    if (strictPasses(candidate, directMs, refMs)) {
      this.accept(candidate, live, directMs, refMs);
      return;
    }
    logCandidateRejectVsLive(candidate, directMs, live);
    this.reject(candidate, directMs, refMs);
  }

  private reject(candidate: DirectCandidate, directMs: number | null, refMs: number | null): void {
    const { peerId, session, rtcEpoch } = candidate;
    const recheck = candidate.kind === 'recheck';
    if (candidate.versusDirect) {
      this.pendingArm.delete(peerId);
      this.end(session, peerId, recheck ? RECHECK_REJECT_REASON : 'route-measure-reject', rtcEpoch);
      return;
    }
    if (candidate.kind === 'promote' || candidate.kind === 'promote-ws') {
      const rec = this.host.recordOf(peerId);
      const backoffMs = armPromoteBackoff(rec, this.host.now(), candidate.fromTransport);
      this.end(session, peerId, 'dc-promote-reject', rtcEpoch, backoffMs);
      logPromoteReject(candidate, directMs, refMs, backoffMs);
      return;
    }
    if (recheck) {
      this.end(session, peerId, RECHECK_REJECT_REASON, rtcEpoch);
      logRecheckReject(candidate, refMs);
      return;
    }
    this.end(session, peerId, 'route-measure-reject', rtcEpoch);
    if (candidate.kind === 'degraded') this.armDegraded(peerId);
  }

  private armDegraded(peerId: string): void {
    if (this.hasDegraded(peerId)) {
      this.pendingArm.add(peerId);
      return;
    }
    this.pendingArm.delete(peerId);
    this.host.armDegradedBackoff(peerId);
  }

  private accept(
    candidate: DirectCandidate,
    prev: LivePeer | undefined,
    directMs: number | null,
    refMs: number | null
  ): void {
    rememberCandidateMeta(candidate);
    if (directMs != null) noteMeasuredProof(candidate.peerId);
    if (prev?.session === candidate.session) {
      adoptSessionRtcUnsub(candidate.session, prev);
      this.noteInstalled(candidate, prev, directMs, refMs, false);
      return;
    }
    const kept = this.host.forceInstall(
      candidate.session,
      candidate.peerId,
      candidate.transport,
      candidate.initiatedBy,
      candidate.gen,
      candidate.remoteAddress,
      candidate.dcAttemptId,
      candidate.rtcEpoch
    );
    if (!kept) {
      this.reject(candidate, directMs, refMs);
      return;
    }
    const live = this.host.live(candidate.peerId);
    adoptSessionRtcUnsub(candidate.session, live);
    this.noteInstalled(candidate, live ?? prev, directMs, refMs, prev?.session !== kept);
    if (!candidate.versusDirect) {
      maybeRetireOptimisation(candidate.kind, prev, kept, this.host.finishRetire);
    }
  }

  private end(
    session: LinkSession,
    peerId: string,
    reason: string,
    epoch?: number,
    retryAfterMs?: number
  ): void {
    closeRouteSession({
      selfId: this.host.selfId(),
      peerId,
      session,
      also: this.host.live(peerId)?.session,
      reason,
      epoch,
      retryAfterMs,
    });
  }

  private noteInstalled(
    candidate: DirectCandidate,
    live: LivePeer | undefined,
    directMs: number | null,
    refMs: number | null,
    switched: boolean
  ): void {
    if (live && directMs != null) {
      live.rttMs = directMs;
      markLiveDcProven(live);
    }
    const peerId = candidate.peerId;
    resetPromoteBackoff(this.host.recordOf(peerId));
    const wasDegraded = candidate.kind === 'degraded' || this.host.isDegraded(peerId);
    const leaderVerdict = !candidate.follower && isSingleDeciderKind(candidate.kind);
    if (wasDegraded || leaderVerdict) signalRoutePromoted(candidate.session);
    if (wasDegraded) {
      this.pendingArm.delete(peerId);
      this.host.resetPeer(peerId);
    }
    if (!candidate.follower) logCandidateInstalled(candidate, directMs, refMs, switched);
  }
}

function routeCloseReason(msg: Record<string, unknown>): string {
  return typeof msg.reason === 'string' && msg.reason ? msg.reason : 'link.route-close';
}

function recheckKind(prev: LivePeer): 'recheck' | 'continue' {
  return prev.transport === 'dc' && wsRecheckEnabled() ? 'recheck' : 'continue';
}
