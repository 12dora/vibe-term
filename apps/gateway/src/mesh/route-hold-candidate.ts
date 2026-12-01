import type { LinkSession } from '@vibeterm/shared/link';
import { PEER_TRANSPORT_RANK } from './peer-manager-state';
import type { LivePeer } from './peer-reconnect-wake';
import type { TrackInterceptInput } from './route-degrade';
import type { PeerRouteRecord } from './route-degrade-record';
import {
  DC_PROMOTE_BACKOFF_CAP_MS,
  ROUTE_PROMOTE_SAMPLES,
  dcNotSlowerThanWs,
  dcPromoteAdditiveMs,
  dcPromoteRatio,
  dcPromoteTooSlow,
  isDirectTransport,
  nextDcPromoteBackoffMs,
  shouldPromoteDirect,
} from './route-policy';
import { currentDcProofGeneration, markDcLinkProof } from './rtc/dc-link-proof';
import { rememberInstallMeta } from './session-binding';
import type { MeshScheduler, PeerTransportKind } from './types';

/**
 * degraded：live 是中继时的直连候选；promote：DC 替换 relay（宽门）；promote-ws：DC 替换已测 RTT 的
 * ws-secure（不慢于 ws）；reroll：重掷出的直连；recheck：live DC 时复测 ws-secure。
 */
export type HoldKind = 'degraded' | 'promote' | 'promote-ws' | 'reroll' | 'recheck';

export type DirectTransport = 'dc' | 'ws-secure';

export type CandidateOffer = {
  session: LinkSession;
  peerNodeId: string;
  transport: DirectTransport;
  initiatedBy: string;
  gen: number;
  remoteAddress?: string | null;
  dcAttemptId?: string | null;
  rtcEpoch?: number;
  quiesceCapable?: boolean;
};

export type HoldHost = {
  now(): number;
  selfId(): string;
  mode(): string;
  isDegraded(peerId: string): boolean;
  allowsInboundDirect(): boolean;
  scheduler: MeshScheduler;
  live(peerId: string): LivePeer | undefined;
  relayMs(peerId: string, live: LivePeer | undefined): number | null;
  recordOf(peerId: string): PeerRouteRecord;
  resetPeer(peerId: string): void;
  armDegradedBackoff(peerId: string): void;
  watchMeasure(session: LinkSession, peerId: string): void;
  recordPathRtt?(peerId: string, transport: DirectTransport, sampleMs: number): void;
  forceInstall(
    session: LinkSession,
    peerNodeId: string,
    transport: PeerTransportKind,
    initiatedBy: string,
    gen: number,
    remoteAddress?: string | null,
    dcAttemptId?: string | null,
    rtcEpoch?: number
  ): LinkSession | null;
  finishRetire(live: LivePeer, reason: string): void;
};

export type DirectCandidate = {
  session: LinkSession;
  peerId: string;
  transport: DirectTransport;
  initiatedBy: string;
  gen: number;
  remoteAddress: string | null;
  dcAttemptId: string | null;
  rtcEpoch?: number;
  quiesceCapable: boolean;
  kind: HoldKind;
  missedPongs: number;
  samples: number[];
  samplesNeeded: number;
  queueStreams: boolean;
  fromTransport: string;
  baselineRelayMs: number | null;
  /** 测完时 live 已不是持有时那条：对照当前 live 结算，换上时排空不硬退役，被拒不挂退避。 */
  versusDirect: boolean;
  /** recheck / promote-ws 的非 leader 端：不测不判，等 leader 的 route-promoted 或安全超时。 */
  follower: boolean;
  /** 持有开始时的 live session。 */
  liveAtHold: LinkSession | null;
  pingTimer: { clear: () => void } | null;
  pingSentAt: number | null;
  abort: AbortController | null;
};

/** 持续 ping 攒 3 个样本的种类；其余种类 1 个样本 + 超时。 */
export function measuresOverTime(kind: HoldKind): boolean {
  return kind === 'degraded' || kind === 'recheck';
}

/** 两端各持有同一条 recheck / promote-ws 候选，只由 winningDialInitiator 一端判定。 */
export function isSingleDeciderKind(kind: HoldKind): boolean {
  return kind === 'recheck' || kind === 'promote-ws';
}

/** follower 安全超时：到期还没收到 route-promoted 或装上证据就关掉候选，绝不照装。 */
export const FOLLOWER_RECHECK_TIMEOUT_MS = 25_000;
export const FOLLOWER_PROMOTE_WS_TIMEOUT_MS = 10_000;

export function followerTimeoutMs(kind: HoldKind): number {
  return kind === 'recheck' ? FOLLOWER_RECHECK_TIMEOUT_MS : FOLLOWER_PROMOTE_WS_TIMEOUT_MS;
}

export function createCandidate(
  input: TrackInterceptInput,
  kind: HoldKind,
  baselineMs: number | null,
  follower: boolean
): DirectCandidate {
  return {
    session: input.session,
    peerId: input.peerNodeId,
    transport: isDirectTransport(input.transport) ? input.transport : 'dc',
    initiatedBy: input.initiatedBy,
    gen: input.gen,
    remoteAddress: input.remoteAddress,
    dcAttemptId: input.dcAttemptId,
    rtcEpoch: input.rtcEpoch,
    quiesceCapable: input.quiesceCapable === true,
    kind,
    missedPongs: 0,
    samples: [],
    samplesNeeded: measuresOverTime(kind) ? ROUTE_PROMOTE_SAMPLES : 1,
    queueStreams: kind !== 'degraded',
    fromTransport: input.prev?.transport ?? 'relay',
    baselineRelayMs: baselineMs,
    versusDirect: false,
    follower,
    liveAtHold: input.prev?.session ?? null,
    pingTimer: null,
    pingSentAt: null,
    abort: null,
  };
}

export function candidatePasses(
  candidate: DirectCandidate,
  directMs: number | null,
  refMs: number | null
): boolean {
  if (candidate.kind === 'promote') return promotePasses(directMs, refMs);
  if (directMs == null || refMs == null) return false;
  if (candidate.kind === 'promote-ws') return dcNotSlowerThanWs(directMs, refMs);
  return candidate.samples.every((ms) => shouldPromoteDirect(ms, refMs));
}

/** 每个样本都比参照明显更快（shouldPromoteDirect）。 */
export function strictPasses(
  candidate: DirectCandidate,
  directMs: number | null,
  refMs: number | null
): boolean {
  if (directMs == null || refMs == null) return false;
  return candidate.samples.every((ms) => shouldPromoteDirect(ms, refMs));
}

function promotePasses(directMs: number | null, relayMs: number | null): boolean {
  if (directMs == null) return true;
  if (relayMs == null) return true;
  return !dcPromoteTooSlow(directMs, relayMs, dcPromoteRatio(), dcPromoteAdditiveMs());
}

/** promoteNow：有样本的取最大样本最小者；都没样本取 transport 档位高者。 */
export function pickBestCandidate(list: DirectCandidate[]): DirectCandidate | null {
  let best: DirectCandidate | null = null;
  for (const candidate of list) {
    if (!best || betterCandidate(candidate, best)) best = candidate;
  }
  return best;
}

function betterCandidate(a: DirectCandidate, b: DirectCandidate): boolean {
  const aMs = a.samples.length > 0 ? Math.max(...a.samples) : null;
  const bMs = b.samples.length > 0 ? Math.max(...b.samples) : null;
  if (aMs != null && bMs != null) return aMs < bMs;
  if (aMs != null || bMs != null) return aMs != null;
  return PEER_TRANSPORT_RANK[a.transport] > PEER_TRANSPORT_RANK[b.transport];
}

/** degraded：另一条候选已装成直连；其余种类：live 已不是持有时那条。 */
export function liveMovedSinceHold(
  candidate: DirectCandidate,
  live: LivePeer | undefined
): boolean {
  if (candidate.kind !== 'degraded') return live?.session !== candidate.liveAtHold;
  return live != null && live.session !== candidate.session && isDirectTransport(live.transport);
}

export function settleRefMs(
  host: Pick<HoldHost, 'relayMs'>,
  candidate: DirectCandidate,
  live: LivePeer | undefined
): number | null {
  if (candidate.kind !== 'degraded') {
    if (live && live.session !== candidate.session && live.rttMs != null) return live.rttMs;
    return candidate.baselineRelayMs;
  }
  if (live && live.session !== candidate.session && live.transport === 'relay') {
    return host.relayMs(candidate.peerId, live);
  }
  return candidate.baselineRelayMs;
}

export function offerAsTrack(input: CandidateOffer, live: LivePeer): TrackInterceptInput {
  return {
    session: input.session,
    peerNodeId: input.peerNodeId,
    transport: input.transport,
    initiatedBy: input.initiatedBy,
    gen: input.gen,
    remoteAddress: input.remoteAddress ?? null,
    dcAttemptId: input.dcAttemptId ?? null,
    rtcEpoch: input.rtcEpoch,
    quiesceCapable: input.quiesceCapable,
    prev: live,
  };
}

export function rememberOfferMeta(input: CandidateOffer): void {
  rememberInstallMeta(input.session, {
    remoteAddress: input.remoteAddress ?? null,
    dcAttemptId: input.dcAttemptId ?? null,
    rtcEpoch: input.rtcEpoch,
    quiesceCapable: input.quiesceCapable === true,
  });
}

export function rememberCandidateMeta(candidate: DirectCandidate): void {
  rememberInstallMeta(candidate.session, {
    remoteAddress: candidate.remoteAddress,
    dcAttemptId: candidate.dcAttemptId,
    rtcEpoch: candidate.rtcEpoch,
    ...(candidate.quiesceCapable ? { quiesceCapable: true as const } : {}),
  });
}

export function noteMeasuredProof(peer: string): void {
  const generation = currentDcProofGeneration(peer);
  if (generation !== undefined) markDcLinkProof(peer, generation);
}

export function fmtMs(value: number | null | undefined): string {
  return value == null ? '-' : String(Math.round(value));
}

export function maxSample(candidate: DirectCandidate): number | null {
  return candidate.samples.length > 0 ? Math.max(...candidate.samples) : null;
}

export function installOffer(host: HoldHost, input: CandidateOffer): 'installed' | 'rejected' {
  rememberOfferMeta(input);
  const kept = host.forceInstall(
    input.session,
    input.peerNodeId,
    input.transport,
    input.initiatedBy,
    input.gen,
    input.remoteAddress ?? null,
    input.dcAttemptId ?? null,
    input.rtcEpoch
  );
  return kept ? 'installed' : 'rejected';
}

/** DC 晋升被拒：每对端指数退避；live transport 变了就从起步值重来。返回本次退避时长。 */
export function armPromoteBackoff(
  rec: PeerRouteRecord,
  now: number,
  liveTransport: string
): number {
  const prevMs = rec.promoteBackoffTransport === liveTransport ? rec.promoteBackoffMs : 0;
  const ms = nextDcPromoteBackoffMs(prevMs);
  rec.promoteBackoffMs = ms;
  rec.promoteBackoffTransport = liveTransport;
  rec.promoteBackoffUntil = now + ms;
  return ms;
}

export function resetPromoteBackoff(rec: PeerRouteRecord): void {
  rec.promoteBackoffUntil = 0;
  rec.promoteBackoffMs = 0;
  rec.promoteBackoffTransport = null;
}

/** follower 收到 leader 的 link.route-close（DC 晋升被拒 / 退避）：按 leader 给的时长一起退避。 */
export function adoptRemotePromoteBackoff(
  rec: PeerRouteRecord,
  now: number,
  liveTransport: string,
  msg: Record<string, unknown>
): boolean {
  if (msg.reason !== 'dc-promote-reject' && msg.reason !== 'dc-promote-backoff') return false;
  const raw = msg.retryAfterMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return false;
  const ms = Math.min(raw, DC_PROMOTE_BACKOFF_CAP_MS);
  rec.promoteBackoffMs = ms;
  rec.promoteBackoffTransport = liveTransport;
  rec.promoteBackoffUntil = Math.max(rec.promoteBackoffUntil, now + ms);
  return true;
}

/** 当前 live 对这条退避账还剩多少毫秒；transport 对不上或已过期为 0。 */
export function promoteCoolingLeftMs(
  rec: PeerRouteRecord,
  now: number,
  liveTransport: string
): number {
  if (now >= rec.promoteBackoffUntil) return 0;
  const owner = rec.promoteBackoffTransport;
  return owner == null || owner === liveTransport ? rec.promoteBackoffUntil - now : 0;
}
