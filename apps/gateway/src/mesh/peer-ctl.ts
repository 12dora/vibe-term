import type { RtcSignalMessage } from './mesh-deps';
import { noteIncomingRouteClose } from './peer-dc-proof';
import type { PeerManagerState } from './peer-manager-state';
import { RTC_PEER_INBOX_MAX_MESSAGES } from './peer-manager-state';
import { sendPeerCtlQuiet } from './peer-path-view';
import { parseOpenPayload } from './peer-protocol';
import type { LivePeer } from './peer-reconnect-wake';
import {
  type PeerUpgradeOpts,
  deliverRtcSignal,
  peerInitiatedRtcAttemptInput,
  shouldDropUnboundRtcSignal,
  shouldStartRtcAttempt,
} from './peer-rtc-wake';
import { decodeSdpSignal, isRtcWakeSdp, peerRtcSession } from './rtc/ice';
import type { DcOfferBlockReason } from './rtc/rtc-dial-breaker';
import { rtcLog } from './rtc/rtc-log';
import { dcOfferDeclineCtl, isDcOfferDecline } from './rtc/rtc-offer-decline';

export type PeerCtlHost = {
  identity: { nodeId: string };
  state: PeerManagerState;
  statusSync: {
    applyPeerStatus: (live: LivePeer, msg: Record<string, unknown>) => Promise<void>;
    serveKeyLog: (live: LivePeer, msg: Record<string, unknown>) => Promise<void>;
    applyKeyLogRes: (msg: Record<string, unknown>) => Promise<void>;
  };
  registry: { onPeerPong: (live: LivePeer) => void };
  drain: { handleLinkCtl: (live: LivePeer, t: string, msg: Record<string, unknown>) => void };
  dialer: {
    hasDcInflight: (nodeId: string) => boolean;
    dcCapable: (nodeId: string) => boolean;
  };
  reroll: { interceptRtc: (fromNodeId: string, msg: RtcSignalMessage) => boolean };
  dcUpgrade: {
    dcBreaker: {
      shouldAcceptAnswer: (nodeId: string) => boolean;
      inboundBlock: (nodeId: string) => DcOfferBlockReason | null;
      noteInboundAccepted?: (nodeId: string) => void;
      noteAnswerAccepted?: (nodeId: string) => void;
      refusalCooldown?: (nodeId: string) => { until: number | null; retryAfterMs: number };
    };
  };
  /** 活链路非 DC 走 ctl，否则走 uplink。没有时只在已有 live 上发。 */
  sendRtcSignal?: (peerNodeId: string, msg: RtcSignalMessage) => void;
  rtcListeners: Map<string, Set<(msg: RtcSignalMessage) => void>>;
  onBrowserSignal: ((msg: RtcSignalMessage, fromNodeId?: string) => void) | null;
  isTrusted: (nodeId: string) => boolean;
  maybeUpgrade: (nodeId: string, opts: PeerUpgradeOpts) => void;
  handleIncomingRtcWake: (fromNodeId: string, msg: RtcSignalMessage) => void;
  /** 路由层 DC 晋升退避剩余毫秒（0 = 不在退避）。退避中入站 offer 直接回 cooling。 */
  promoteCoolingMs?: (nodeId: string) => number;
};

function runCtlAsync(kind: string, peer: string, work: () => Promise<void>): void {
  void work().catch((err) => {
    rtcLog('ctl failed', {
      peer,
      kind,
      reason: err instanceof Error ? err.message : String(err),
    });
  });
}

function rtcSignalFromCtl(msg: Record<string, unknown>): RtcSignalMessage {
  return {
    rtcSession: typeof msg.rtcSession === 'string' ? msg.rtcSession : '',
    from: msg.from === 'browser' ? 'browser' : 'node',
    to: typeof msg.to === 'string' ? msg.to : '',
    sdp: typeof msg.sdp === 'string' ? msg.sdp : null,
    candidate: typeof msg.candidate === 'string' ? msg.candidate : null,
  };
}

function dispatchSyncPeerCtl(
  host: PeerCtlHost,
  live: LivePeer,
  t: string,
  msg: Record<string, unknown>
): void {
  if (t === 'ping') sendPeerCtlQuiet(live, { t: 'pong' });
  else if (t === 'pong') host.registry.onPeerPong(live);
  else if (t === 'link.route-close') noteIncomingRouteClose(live, msg, host.state.scheduler.now());
  else if (t.startsWith('link.')) host.drain.handleLinkCtl(live, t, msg);
  else if (t === 'rtc.signal') {
    const signal = rtcSignalFromCtl(msg);
    if (signal.from === 'browser') host.onBrowserSignal?.(signal, live.peerNodeId);
    else receiveRtcSignal(host, live.peerNodeId, signal);
  }
}

export function handlePeerCtl(host: PeerCtlHost, live: LivePeer, bytes: Uint8Array): void {
  const msg = parseOpenPayload(bytes);
  if (!msg || typeof msg.t !== 'string') return;
  const t = msg.t;
  const asyncCtl = {
    'node.status': () => host.statusSync.applyPeerStatus(live, msg),
    'key.log.req': () => host.statusSync.serveKeyLog(live, msg),
    'key.log.res': () => host.statusSync.applyKeyLogRes(msg),
  } as const;
  const work = asyncCtl[t as keyof typeof asyncCtl];
  if (work) runCtlAsync(t, live.peerNodeId, work);
  else dispatchSyncPeerCtl(host, live, t, msg);
}

function pushRtcInbox(host: PeerCtlHost, fromNodeId: string, msg: RtcSignalMessage): boolean {
  const inbox = host.state.rtcInbox.get(fromNodeId) ?? [];
  if (inbox.length >= RTC_PEER_INBOX_MAX_MESSAGES) return false;
  inbox.push({ message: msg, receivedAt: host.state.scheduler.now() });
  host.state.rtcInbox.set(fromNodeId, inbox);
  return true;
}

function offerDeclineCooldown(
  host: PeerCtlHost,
  fromNodeId: string,
  block: DcOfferBlockReason | null,
  promoteMs: number
): { until: number | null | undefined; retryAfterMs: number } {
  if (!block && promoteMs > 0) return { until: null, retryAfterMs: promoteMs };
  const cooldown = host.dcUpgrade.dcBreaker.refusalCooldown?.(fromNodeId);
  const retryAfterMs =
    cooldown?.retryAfterMs && cooldown.retryAfterMs > 0 ? cooldown.retryAfterMs : 30_000;
  return { until: cooldown?.until, retryAfterMs };
}

function declineBlockedInboundOffer(
  host: PeerCtlHost,
  fromNodeId: string,
  msg: RtcSignalMessage
): 'accepted' | 'declined' | 'n/a' {
  if (!msg.sdp) return 'n/a';
  const decoded = decodeSdpSignal(msg.sdp);
  if (decoded?.type !== 'offer') return 'n/a';
  const breaker = host.dcUpgrade.dcBreaker;
  const block = breaker.inboundBlock(fromNodeId);
  const promoteMs = host.promoteCoolingMs?.(fromNodeId) ?? 0;
  if (!block && promoteMs <= 0 && breaker.shouldAcceptAnswer(fromNodeId)) {
    breaker.noteInboundAccepted?.(fromNodeId);
    breaker.noteAnswerAccepted?.(fromNodeId);
    return 'accepted';
  }
  const cooldown = offerDeclineCooldown(host, fromNodeId, block, promoteMs);
  const ctl = dcOfferDeclineCtl({
    rtcSession: msg.rtcSession || peerRtcSession(host.identity.nodeId, fromNodeId),
    to: fromNodeId,
    reason: block ?? 'cooling',
    until: cooldown.until,
    retryAfterMs: cooldown.retryAfterMs,
    epoch: decoded.epoch,
    promote: !block && promoteMs > 0,
  });
  const signal: RtcSignalMessage = {
    rtcSession: ctl.rtcSession,
    from: 'node',
    to: ctl.to,
    sdp: ctl.sdp,
    candidate: null,
  };
  if (host.sendRtcSignal) host.sendRtcSignal(fromNodeId, signal);
  else {
    const live = host.state.live.get(fromNodeId);
    if (live) sendPeerCtlQuiet(live, ctl);
  }
  return 'declined';
}

function answererCanStartDc(
  host: PeerCtlHost,
  fromNodeId: string,
  offerVerdict: 'accepted' | 'n/a'
): boolean {
  if (!host.dialer.dcCapable(fromNodeId)) return false;
  if (offerVerdict === 'accepted') return true;
  return host.dcUpgrade.dcBreaker.inboundBlock(fromNodeId) !== 'disabled';
}

function dropUnboundDecline(
  msg: RtcSignalMessage,
  pending: boolean,
  upgrading: boolean,
  inflight: boolean
): boolean {
  return isDcOfferDecline(msg.sdp) && !pending && !upgrading && !inflight;
}

function bufferOrStartRtcAttempt(
  host: PeerCtlHost,
  fromNodeId: string,
  msg: RtcSignalMessage
): void {
  const pending = host.state.pending.has(fromNodeId);
  const upgrading = host.state.upgrading.has(fromNodeId);
  const inflight = host.dialer.hasDcInflight(fromNodeId);
  if (dropUnboundDecline(msg, pending, upgrading, inflight)) return;
  if (
    shouldDropUnboundRtcSignal({
      selfNodeId: host.identity.nodeId,
      fromNodeId,
      message: msg,
      attemptExists: pending || upgrading || inflight || host.state.rtcInbox.has(fromNodeId),
    })
  )
    return;
  // 被拒绝的 offer 不能进 rtcInbox，否则之后的出站探测会把它回放到新 PC。
  // 刚记下的 accept 只限制下一条 offer，不能把这一条自己挡掉。
  const offerVerdict = declineBlockedInboundOffer(host, fromNodeId, msg);
  if (offerVerdict === 'declined') return;
  if (!pushRtcInbox(host, fromNodeId, msg)) return;
  const attempt = peerInitiatedRtcAttemptInput({
    dcCapable: answererCanStartDc(host, fromNodeId, offerVerdict),
    dcInflight: inflight,
    upgrading,
    live: host.state.live.get(fromNodeId),
  });
  if (shouldStartRtcAttempt(attempt)) {
    host.maybeUpgrade(fromNodeId, { cooldown: false, userPath: true, peerInitiated: true });
  }
}

export function receiveRtcSignal(
  host: PeerCtlHost,
  fromNodeId: string,
  msg: RtcSignalMessage
): void {
  if (msg.from === 'browser') {
    host.onBrowserSignal?.(msg, fromNodeId);
    return;
  }
  if (!host.isTrusted(fromNodeId)) return;
  if (isRtcWakeSdp(msg.sdp)) {
    host.handleIncomingRtcWake(fromNodeId, msg);
    return;
  }
  if (host.reroll.interceptRtc(fromNodeId, msg)) return;
  const delivered = deliverRtcSignal(host.rtcListeners.get(fromNodeId), msg);
  if (delivered) return;
  bufferOrStartRtcAttempt(host, fromNodeId, msg);
}
