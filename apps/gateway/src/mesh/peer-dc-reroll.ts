import type { LinkSession } from '@vibeterm/shared/link';
import { encodeJsonBytes } from './ctl';
import {
  DC_REROLL_CAP,
  DC_REROLL_MAX_PER_HOUR,
  DC_REROLL_MIN_INTERVAL_MS,
  DC_REROLL_REQUEST_WINDOW_MS,
  DC_REROLL_WINDOW_MS,
  type DirectRerollTransport,
  decideDcReroll,
} from './dc-reroll-policy';
import type { RtcSignalMessage } from './mesh-deps';
import { logLine } from './mesh-log';
import { consumeIgnoredRerollOffer, dropInboxMessage } from './peer-dc-reroll-offer';
import { winningDialInitiator } from './peer-direct-attempt';
import { type PeerManagerState, RTC_PEER_INBOX_MAX_MESSAGES } from './peer-manager-state';
import { maxOpenDcEpoch, openPathsOf, peerMultiPathCapable } from './peer-paths';
import { PEER_LINK_REROLL_REQUEST, parseLinkRerollRequest } from './peer-protocol';
import type { LivePeer } from './peer-reconnect-wake';
import { RTC_SIGNAL_INBOX_TTL_MS, type RtcSignalInboxEntry } from './peer-rtc-wake';
import { decodeCandidateSignal, decodeSdpSignal } from './rtc/ice';
import { rtcLog } from './rtc/rtc-log';

/** 候选在 rtcInbox 里最多占的条数（总上限 RTC_PEER_INBOX_MAX_MESSAGES=32），其余留给 offer。 */
export const DC_REROLL_CANDIDATE_INBOX_CAP = 16;

export type DcRerollRecord = {
  count: number;
  windowStartedAt: number;
  lastAt: number | null;
  /** 本端刚发出 reroll-request，对端随后的 offer 不再二次记预算。 */
  pendingPeerRequest?: boolean;
};

export type DirectRerollOpts = { answer: boolean; transport?: DirectRerollTransport };

export type DcRerollDeps = {
  breakerAllows: (nodeId: string) => boolean;
  hasDcInflight: (nodeId: string) => boolean;
  hasWsRerollInflight?: (nodeId: string) => boolean;
  dcCapable?: (nodeId: string) => boolean;
  /** 同传输再拨一条新五元组，登记为另一条路径；`answer` 仅 DC 应答侧使用。 */
  dialReroll: (nodeId: string, opts: DirectRerollOpts) => Promise<LinkSession | null>;
  /** 应答侧发 `link.reroll-request`；测试可注入。缺省走 session.ctl。 */
  sendPeerCtl?: (live: LivePeer, msg: Record<string, unknown>) => void;
  /** 应答侧 offer 是否放行（限速、disabled；回应本端请求可绕过限速）；缺省放行。 */
  answererAllows?: (nodeId: string, opts?: { respondsToOurRequest?: boolean }) => boolean;
  /** 接了对端的重掷 offer：记应答限速与 disabled 入站槽。 */
  noteAnswerAccepted?: (nodeId: string) => void;
  sendRtcSignal?: (peerNodeId: string, msg: RtcSignalMessage) => void;
};

let disabledLogged = false;

/** 关掉之后本端既不触发重掷，也不在 link.hello 里报 reroll 能力，对端因此也不会来拨。 */
export function dcRerollEnabled(): boolean {
  const enabled = process.env.VIBETERM_DC_REROLL?.trim().toLowerCase() !== 'off';
  if (!enabled && !disabledLogged) {
    disabledLogged = true;
    logLine('[mesh][rtc]', 'dc reroll disabled by VIBETERM_DC_REROLL=off');
  }
  return enabled;
}

export function resetDcRerollEnvLogForTest(): void {
  disabledLogged = false;
}

function id8(nodeId: string): string {
  return nodeId.slice(0, 8);
}

function round(ms: number): number {
  return Math.round(ms);
}

/**
 * 直连重掷的触发与应答。挂在 PeerManager 上，被三处调用：
 * live 路径评分更新（与同传输最佳评分比较）、`link.hello` 的能力位、收到对端 rtc 信令。
 * 重掷出来的 session 只是同传输的另一条路径，留哪条由 lifecycle owner 去重决定。
 */
export class DcRerollCoordinator {
  private readonly state: PeerManagerState;
  private readonly deps: DcRerollDeps;
  /** 入站 `link.reroll-request` 每对端 60 s 至多处理一条，不论是否通过校验。 */
  private readonly inboundRequestAt = new Map<string, number>();

  constructor(state: PeerManagerState, deps: DcRerollDeps) {
    this.state = state;
    this.deps = deps;
  }

  /** 本端要不要在 link.hello 里报 reroll 能力。 */
  helloCaps(): string[] {
    return dcRerollEnabled() ? [DC_REROLL_CAP] : [];
  }

  noteHelloCaps(live: LivePeer, caps: readonly unknown[]): void {
    if (caps.includes(DC_REROLL_CAP)) live.rerollCapable = true;
  }

  /** live 路径评分更新：与同传输近 30 min 最佳评分比较，慢了就重掷或请对端重掷。 */
  onPathScore(path: LivePeer): void {
    const nodeId = path.peerNodeId;
    if (this.state.live.get(nodeId) !== path) return;
    if (!dcRerollEnabled() || this.busy(nodeId)) return;
    // 重掷出的新 session 靠 D5 去重收敛；旧对端（无 multi-path）不会去重，按旧单会话语义踢链。
    if (!peerMultiPathCapable(this.state, nodeId)) return;
    const now = this.state.scheduler.now();
    const rec = this.recordOf(nodeId, now);
    const decision = decideDcReroll({
      transport: path.transport,
      rttMs: path.rttMs,
      samples: path.rtt.sampleCount(now),
      linkAgeMs: now - path.linkSinceAt,
      bestKnownMs: this.state.bestScores.best(nodeId, path.transport, now),
      rerolls: rec,
      lastRerollAt: rec.lastAt,
      quiesceCapable: path.quiesceCapable,
      peerCapable: path.rerollCapable === true,
      isOfferer: this.isInitiator(nodeId),
      canRequest: path.rerollCapable === true,
      breakerAllows: this.deps.breakerAllows(nodeId),
      now,
    });
    if (!decision.reroll) return;
    if (this.isInitiator(nodeId)) {
      this.start(path, rec, decision.currentMs, decision.bestMs, now);
    } else {
      this.requestReroll(path, rec, decision.currentMs, decision.bestMs, now);
    }
  }

  /**
   * 手动重掷：跳过 RTT 阈值，其余门（inflight / initiator / quiesce / 对端能力 / 熔断 / 预算）照旧。
   * 用于诊断与测试，走的是与自动触发完全相同的拨号与换链路径。DC 与 ws-secure 都认。
   */
  forceReroll(nodeId: string): boolean {
    if (!dcRerollEnabled()) return false;
    const live = this.state.live.get(nodeId);
    if (!this.canForce(live)) return false;
    const now = this.state.scheduler.now();
    const rec = this.recordOf(nodeId, now);
    if (rec.count >= DC_REROLL_MAX_PER_HOUR) return false;
    const best = this.state.bestScores.best(nodeId, live.transport, now);
    this.start(live, rec, live.rttMs ?? 0, best ?? 0, now);
    return true;
  }

  /**
   * 入站 `link.reroll-request`：先按对端 60 s 限流（不论校验成败），再走 forceReroll 同款门闩。
   * 通过则 `reason=peer-request` 起拨；否则 debug 丢掉。
   */
  handlePeerRequest(live: LivePeer, msg: Record<string, unknown>): void {
    if (!dcRerollEnabled()) return;
    const now = this.state.scheduler.now();
    const nodeId = live.peerNodeId;
    const prevAt = this.inboundRequestAt.get(nodeId);
    if (prevAt != null && now - prevAt < DC_REROLL_MIN_INTERVAL_MS) {
      rtcLog('reroll_request_ignored', { peer: id8(nodeId), reason: 'rate' });
      return;
    }
    this.inboundRequestAt.set(nodeId, now);
    const parsed = parseLinkRerollRequest(msg);
    const reason = this.peerRequestRejectReason(live, parsed, now);
    if (reason || !parsed) {
      rtcLog('reroll_request_ignored', { peer: id8(nodeId), reason: reason ?? 'malformed' });
      return;
    }
    this.start(
      live,
      this.recordOf(nodeId, now),
      parsed.currentMs,
      parsed.bestMs,
      now,
      'peer-request'
    );
  }

  /** `receiveRtcSignal` 用：offer 与提前到达的 ICE 候选都在这里接管。 */
  interceptRtc(nodeId: string, msg: RtcSignalMessage): boolean {
    return this.interceptOffer(nodeId, msg) || this.interceptCandidate(nodeId, msg);
  }

  interceptOffer(nodeId: string, msg: RtcSignalMessage): boolean {
    if (!dcRerollEnabled() || !msg.sdp) return false;
    const offer = decodeSdpSignal(msg.sdp);
    if (offer?.type !== 'offer') return false;
    const now = this.state.scheduler.now();
    const pending = this.state.rerolls.get(nodeId);
    const respondsToOurRequest = pending != null && this.isAnsweringOwnRequest(pending, now);
    const ignored = consumeIgnoredRerollOffer({
      dc: this.openDcView(nodeId),
      offerEpoch: offer.epoch,
      inflight: this.deps.hasDcInflight(nodeId),
      isAnswerer: !this.isInitiator(nodeId),
      answererAllows: this.deps.answererAllows?.(nodeId, { respondsToOurRequest }) !== false,
      send: this.deps.sendRtcSignal,
      selfId: this.state.identity.nodeId,
      nodeId,
      msg,
    });
    if (ignored === 'skip') return false;
    if (ignored === 'declined') return true;
    if (offer.epoch !== undefined) this.dropForeignCandidates(nodeId, offer.epoch);
    if (!this.enqueueInbox(nodeId, msg)) {
      rtcLog('reroll_offer_ignored', { peer: id8(nodeId), reason: 'inbox-full' });
      return false;
    }
    this.noteRerollOfferAccepted(this.recordOf(nodeId, now), now);
    this.deps.noteAnswerAccepted?.(nodeId);
    void this.deps
      .dialReroll(nodeId, { answer: true, transport: 'dc' })
      .then((session) => {
        if (!session) dropInboxMessage(this.state.rtcInbox, nodeId, msg);
      })
      .catch(() => {
        dropInboxMessage(this.state.rtcInbox, nodeId, msg);
      });
    return true;
  }

  /**
   * 新 epoch 的 ICE 候选可能先于 offer 到达。已建 DC 的监听会把它丢掉但 `delivered`
   * 仍为 true，这里另写入 inbox，留给随后 interceptOffer 起的应答 attempt drain。
   * 打开的 DC 路径都没带 epoch 时：候选带 epoch，且 inbox 里还没有该 epoch 的 offer。
   */
  interceptCandidate(nodeId: string, msg: RtcSignalMessage): boolean {
    if (!dcRerollEnabled() || !msg.candidate || msg.sdp) return false;
    const dc = this.openDcView(nodeId);
    if (!dc || dc.rerollCapable !== true) return false;
    if (this.deps.hasDcInflight(nodeId)) return false;
    const decoded = decodeCandidateSignal(msg.candidate);
    if (!decoded || decoded.epoch === undefined) return false;
    const inbox = this.prunedInbox(nodeId);
    if (!this.candidateEpochEligible(dc.rtcEpoch, decoded.epoch, inbox)) return false;
    // 候选只能占 inbox 的一部分，给随后到达的 offer 留位置；否则迟到/重放候选会把 offer 挤出去。
    if (inbox.filter((entry) => !entry.message.sdp).length >= DC_REROLL_CANDIDATE_INBOX_CAP) {
      return false;
    }
    if (inbox.length >= RTC_PEER_INBOX_MAX_MESSAGES) return false;
    inbox.push({ message: msg, receivedAt: this.state.scheduler.now() });
    this.state.rtcInbox.set(nodeId, inbox);
    return true;
  }

  /** 预算记录按滚动窗口就地重置：窗口过期先归零再累加。 */
  private recordOf(nodeId: string, now: number): DcRerollRecord {
    const prev = this.state.rerolls.get(nodeId);
    if (!prev) {
      const fresh: DcRerollRecord = {
        count: 0,
        windowStartedAt: now,
        lastAt: null,
        pendingPeerRequest: false,
      };
      this.state.rerolls.set(nodeId, fresh);
      return fresh;
    }
    if (now - prev.windowStartedAt >= DC_REROLL_WINDOW_MS) {
      prev.count = 0;
      prev.windowStartedAt = now;
    }
    return prev;
  }

  private start(
    live: LivePeer,
    rec: DcRerollRecord,
    currentMs: number,
    bestMs: number,
    now: number,
    reason: 'slow-path' | 'peer-request' = 'slow-path'
  ): void {
    const transport: DirectRerollTransport = live.transport === 'ws-secure' ? 'ws-secure' : 'dc';
    rec.count += 1;
    rec.lastAt = now;
    const nodeId = live.peerNodeId;
    rtcLog('reroll', {
      peer: id8(nodeId),
      transport,
      reason,
      cur_ms: round(currentMs),
      best_ms: round(bestMs),
      try: `${rec.count}/${DC_REROLL_MAX_PER_HOUR}`,
    });
    void this.deps.dialReroll(nodeId, { answer: false, transport }).catch(() => undefined);
  }

  private requestReroll(
    live: LivePeer,
    rec: DcRerollRecord,
    currentMs: number,
    bestMs: number,
    now: number
  ): void {
    const transport: DirectRerollTransport = live.transport === 'ws-secure' ? 'ws-secure' : 'dc';
    rec.count += 1;
    rec.lastAt = now;
    rec.pendingPeerRequest = true;
    rtcLog('reroll_request', {
      peer: id8(live.peerNodeId),
      transport,
      cur_ms: round(currentMs),
      best_ms: round(bestMs),
      try: `${rec.count}/${DC_REROLL_MAX_PER_HOUR}`,
    });
    this.emitCtl(live, {
      t: PEER_LINK_REROLL_REQUEST,
      transport,
      currentMs,
      bestMs,
    });
  }

  private emitCtl(live: LivePeer, msg: Record<string, unknown>): void {
    if (this.deps.sendPeerCtl) {
      this.deps.sendPeerCtl(live, msg);
      return;
    }
    try {
      void Promise.resolve(live.session.ctl.send(encodeJsonBytes(msg))).catch(() => undefined);
    } catch {
      // 对端已关
    }
  }

  private peerRequestRejectReason(
    live: LivePeer,
    parsed: ReturnType<typeof parseLinkRerollRequest>,
    now: number
  ): string | null {
    if (!parsed) return 'malformed';
    if (parsed.transport !== live.transport) return 'transport';
    if (!this.isInitiator(live.peerNodeId)) return 'not-offerer';
    if (!live.quiesceCapable) return 'quiesce';
    if (!peerMultiPathCapable(this.state, live.peerNodeId)) return 'multi-path';
    if (this.busy(live.peerNodeId)) return 'inflight';
    if (live.transport === 'dc') {
      if (live.rerollCapable !== true) return 'peer-cap';
      if (!this.deps.breakerAllows(live.peerNodeId)) return 'breaker';
    }
    const rec = this.recordOf(live.peerNodeId, now);
    if (rec.count >= DC_REROLL_MAX_PER_HOUR) return 'budget';
    if (rec.lastAt != null && now - rec.lastAt < DC_REROLL_MIN_INTERVAL_MS) return 'cooldown';
    return null;
  }

  private isAnsweringOwnRequest(rec: DcRerollRecord, now: number): boolean {
    return (
      rec.pendingPeerRequest === true &&
      rec.lastAt != null &&
      now - rec.lastAt < DC_REROLL_REQUEST_WINDOW_MS
    );
  }

  private noteRerollOfferAccepted(rec: DcRerollRecord, now: number): void {
    const answeringOwn = this.isAnsweringOwnRequest(rec, now);
    rec.pendingPeerRequest = false;
    if (answeringOwn) return;
    rec.count += 1;
    rec.lastAt = now;
  }

  private busy(nodeId: string): boolean {
    return this.deps.hasDcInflight(nodeId) || this.deps.hasWsRerollInflight?.(nodeId) === true;
  }

  private isInitiator(nodeId: string): boolean {
    return winningDialInitiator(this.state.identity.nodeId, nodeId) === this.state.identity.nodeId;
  }

  /** 对端所有打开的 DC 路径合起来看：最高 epoch，任一路径报过 reroll 能力即认。 */
  private openDcView(nodeId: string): { rerollCapable: boolean; rtcEpoch?: number } | undefined {
    const dcs = openPathsOf(this.state, nodeId).filter((row) => row.transport === 'dc');
    if (dcs.length === 0) return undefined;
    const rerollCapable = openPathsOf(this.state, nodeId).some((row) => row.rerollCapable === true);
    return { rerollCapable, rtcEpoch: maxOpenDcEpoch(this.state, nodeId) };
  }

  private candidateEpochEligible(
    current: number | undefined,
    epoch: number,
    inbox: RtcSignalInboxEntry[]
  ): boolean {
    if (current !== undefined) return epoch > current;
    return !inbox.some((entry) => decodeSdpSignal(entry.message.sdp ?? '')?.epoch === epoch);
  }

  /** offer 落定 epoch 后，把之前按 fallback 入队、epoch 对不上的候选清掉。 */
  private dropForeignCandidates(nodeId: string, epoch: number): void {
    const inbox = this.prunedInbox(nodeId).filter((entry) => {
      if (entry.message.sdp || !entry.message.candidate) return true;
      return decodeCandidateSignal(entry.message.candidate)?.epoch === epoch;
    });
    if (inbox.length === 0) this.state.rtcInbox.delete(nodeId);
    else this.state.rtcInbox.set(nodeId, inbox);
  }

  private prunedInbox(nodeId: string): RtcSignalInboxEntry[] {
    const cutoff = this.state.scheduler.now() - RTC_SIGNAL_INBOX_TTL_MS;
    const inbox = (this.state.rtcInbox.get(nodeId) ?? []).filter((row) => row.receivedAt >= cutoff);
    if (inbox.length === 0) this.state.rtcInbox.delete(nodeId);
    else this.state.rtcInbox.set(nodeId, inbox);
    return inbox;
  }

  private enqueueInbox(nodeId: string, msg: RtcSignalMessage): boolean {
    const inbox = this.prunedInbox(nodeId);
    if (inbox.length >= RTC_PEER_INBOX_MAX_MESSAGES) return false;
    inbox.push({ message: msg, receivedAt: this.state.scheduler.now() });
    this.state.rtcInbox.set(nodeId, inbox);
    return true;
  }

  private canForce(live: LivePeer | undefined): live is LivePeer {
    if (!live) return false;
    if (live.transport !== 'dc' && live.transport !== 'ws-secure') return false;
    if (!peerMultiPathCapable(this.state, live.peerNodeId)) return false;
    if (!live.quiesceCapable || this.busy(live.peerNodeId) || !this.isInitiator(live.peerNodeId)) {
      return false;
    }
    if (live.transport === 'dc') {
      return live.rerollCapable === true && this.deps.breakerAllows(live.peerNodeId);
    }
    return true;
  }
}
