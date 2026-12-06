import { decodeCertificate } from '@vibeterm/shared/auth';
import type { UserStore } from '../auth/user-store';
import type { RtcSignalMessage } from './mesh-deps';
import { declineIncomingWake } from './peer-wake-decline';
import {
  RTC_WAKE_MAX_SKEW_MS,
  type RtcSignalListener,
  type RtcSignaling,
  type RtcWakeFields,
  decodeSdpSignal,
  encodeRtcWakeSdp,
  isCanonicalRtcWakeNonce,
  isRtcWakeDomain,
  parseRtcWakeSdp,
  peerRtcSession,
  verifyRtcWakeSignature,
} from './rtc/ice';
import type { RtcDialBreaker } from './rtc/rtc-dial-breaker';
import { rtcLog, rtcLogRateLimited } from './rtc/rtc-log';
import type { MeshIdentity, MeshScheduler, PeerTransportKind } from './types';
import type { UplinkRtcSignal } from './uplink-protocol';

export const PEER_RTC_WAKE_COOLDOWN_MS = 5_000;
export const PEER_RTC_WAKE_NONCE_CACHE = 256;
export const PEER_RTC_WAKE_VERIFY_BURST = 5;
export const PEER_RTC_WAKE_VERIFY_WINDOW_MS = 5_000;
export const RTC_SIGNAL_INBOX_TTL_MS = 30_000;

export type RtcSignalInboxEntry = {
  message: RtcSignalMessage;
  receivedAt: number;
};

/**
 * 投给本对端的 DC 握手监听者。只有仍订阅着且没有明确拒收（返回 false）的监听者算消费；
 * 没人消费的信令回落到 rtcInbox / 对端发起的新 attempt（已建成的 DC 不吞新 offer 与新 epoch 候选）。
 */
export function deliverRtcSignal(
  listeners: Set<RtcSignalListener> | undefined,
  message: RtcSignalMessage
): boolean {
  if (!listeners || listeners.size === 0) return false;
  let consumed = false;
  for (const listener of [...listeners]) {
    let result: unknown = false;
    try {
      result = listener(message);
    } catch {
      // listener errors must not break signaling
    }
    if (result !== false && listeners.has(listener)) consumed = true;
  }
  return consumed;
}

export function shouldDropUnboundRtcSignal(input: {
  selfNodeId: string;
  fromNodeId: string;
  message: RtcSignalMessage;
  attemptExists: boolean;
}): boolean {
  const decoded = input.message.sdp ? decodeSdpSignal(input.message.sdp) : null;
  const answerToOfferer =
    decoded?.type === 'answer' && input.selfNodeId.toLowerCase() < input.fromNodeId.toLowerCase();
  return answerToOfferer || Boolean(input.message.candidate && !input.attemptExists);
}

/** 对端发起的 DC（wake / 未绑定 offer）：冷却中也要建 PC；已有任一打开的 DC 路径或在途则不拨。 */
export function shouldStartPeerInitiatedDc(input: {
  dcCapable: boolean;
  dcInflight: boolean;
  hasOpenDc: boolean;
}): boolean {
  return input.dcCapable && !input.dcInflight && !input.hasOpenDc;
}

export function restoreRtcInbox(
  inbox: Map<string, RtcSignalInboxEntry[]>,
  peerNodeId: string,
  remainder: RtcSignalInboxEntry[]
): void {
  if (remainder.length === 0) return;
  const existing = inbox.get(peerNodeId) ?? [];
  inbox.set(peerNodeId, remainder.concat(existing));
}

export function replayRtcInbox(
  set: Set<RtcSignalListener>,
  cb: RtcSignalListener,
  inbox: Map<string, RtcSignalInboxEntry[]>,
  peerNodeId: string,
  queued: RtcSignalInboxEntry[]
): void {
  queueMicrotask(() => {
    if (!set.has(cb)) {
      restoreRtcInbox(inbox, peerNodeId, queued);
      return;
    }
    for (let i = 0; i < queued.length; i += 1) {
      cb(queued[i].message);
      if (!set.has(cb)) {
        restoreRtcInbox(inbox, peerNodeId, queued.slice(i));
        return;
      }
    }
  });
}

export type WakeGate = {
  inflight: boolean;
  nextEligibleAt: number;
  deferredAbort: AbortController | null;
};

export type IncomingWakeGate = {
  nextEligibleAt: number;
  verifyTokens: number;
  verifyRefillAt: number;
};

export type RtcWakeLivePeer = {
  transport: PeerTransportKind;
};

export type RtcWakePorts = {
  identity: MeshIdentity;
  userStore: UserStore;
  scheduler: MeshScheduler;
  sendRtcSignal: (peerNodeId: string, msg: RtcSignalMessage) => void;
  dcCapable: (nodeId: string) => boolean;
  dcBreaker?: RtcDialBreaker;
  /** 对端发起的 DC：本端作 offerer 起拨，结果登记为路径。 */
  startPeerInitiatedDc: (nodeId: string) => void;
  stopSignal: () => AbortSignal;
  stopped: () => boolean;
  isTrusted: (nodeId: string) => boolean;
  /** 信令走哪条路径的 ctl：优先非 DC 的 live，其次任一非 DC 路径；没有则走 uplink。 */
  ctlPathFor: (nodeId: string) => RtcWakeLivePeer | undefined;
  hasOpenDc: (nodeId: string) => boolean;
  shouldTryDc: (nodeId: string) => boolean;
  rtcListeners: () => Map<string, Set<RtcSignalListener>>;
  rtcInbox: () => Map<string, RtcSignalInboxEntry[]>;
  hasDcInflight?: (nodeId: string) => boolean;
  sendPeerCtl: (live: RtcWakeLivePeer, payload: Record<string, unknown>) => void;
  uplinkSendCtl: (payload: UplinkRtcSignal) => void;
};

export class RtcWakeGate {
  readonly wakeGate = new Map<string, WakeGate>();
  readonly incomingWakeGate = new Map<string, IncomingWakeGate>();
  readonly rtcWakeNonces = new Map<string, Map<string, number>>();
  private readonly ports: RtcWakePorts;

  constructor(ports: RtcWakePorts) {
    this.ports = ports;
  }

  dispose(): void {
    this.abortDeferredRtcWakes();
    this.wakeGate.clear();
    this.incomingWakeGate.clear();
    this.rtcWakeNonces.clear();
  }

  forgetPeer(nodeId: string): void {
    this.releaseRtcWakeAttempt(nodeId);
    this.wakeGate.delete(nodeId);
    this.incomingWakeGate.delete(nodeId);
    this.rtcWakeNonces.delete(nodeId.toLowerCase());
  }

  signalingFor(peerNodeId: string): RtcSignaling {
    return {
      send: (msg) => this.sendRtcSignal(peerNodeId, msg),
      onMessage: (cb) => {
        const listeners = this.ports.rtcListeners();
        let set = listeners.get(peerNodeId);
        if (!set) {
          set = new Set();
          listeners.set(peerNodeId, set);
        }
        set.add(cb);
        const inbox = this.ports.rtcInbox();
        const queued = inbox.get(peerNodeId);
        if (queued && queued.length > 0) {
          inbox.delete(peerNodeId);
          const cutoff = this.ports.scheduler.now() - RTC_SIGNAL_INBOX_TTL_MS;
          const fresh = queued.filter((entry) => entry.receivedAt >= cutoff);
          replayRtcInbox(set, cb, inbox, peerNodeId, fresh);
        }
        return () => {
          set?.delete(cb);
          if (set && set.size === 0) listeners.delete(peerNodeId);
        };
      },
    };
  }

  sendRtcSignal(peerNodeId: string, msg: RtcSignalMessage): void {
    const payload = {
      t: 'rtc.signal' as const,
      rtcSession: msg.rtcSession,
      from: msg.from,
      to: msg.to,
      ...(msg.sdp ? { sdp: msg.sdp } : {}),
      ...(msg.candidate ? { candidate: msg.candidate } : {}),
    };
    const path = this.ports.ctlPathFor(peerNodeId);
    if (path) {
      this.ports.sendPeerCtl(path, payload);
      return;
    }
    try {
      this.ports.uplinkSendCtl(payload);
    } catch {
      // uplink offline
    }
  }

  handleIncomingRtcWake(fromNodeId: string, msg: RtcSignalMessage): void {
    if (this.ports.stopped()) return;
    const now = this.ports.scheduler.now();
    const gate = this.ensureIncomingWakeGate(fromNodeId);
    const drop = (tag: string, dropped: string, event = 'signal recv') =>
      rtcLogRateLimited(`wake:${tag}:${fromNodeId}`, event, {
        peer: fromNodeId,
        kind: 'wake',
        dropped,
      });
    if (now < gate.nextEligibleAt) {
      drop('rate', 'rate');
      return;
    }
    if (!this.consumeWakeVerifyToken(gate, now)) {
      drop('rate', 'rate');
      return;
    }
    const wake = parseRtcWakeSdp(msg.sdp);
    if (!wake || !this.acceptSignedRtcWake(fromNodeId, msg, wake)) {
      drop('auth', 'auth', 'wake rejected');
      return;
    }
    gate.nextEligibleAt = now + PEER_RTC_WAKE_COOLDOWN_MS;
    if (this.ports.identity.nodeId.toLowerCase() >= fromNodeId.toLowerCase()) {
      drop('role', 'not-offerer');
      return;
    }
    rtcLog('signal recv', { peer: fromNodeId, kind: 'wake' });
    if (this.refuseWake(fromNodeId, msg)) return;
    const start = shouldStartPeerInitiatedDc({
      dcCapable: this.ports.dcCapable(fromNodeId),
      dcInflight: this.ports.hasDcInflight?.(fromNodeId) === true,
      hasOpenDc: this.ports.hasOpenDc(fromNodeId),
    });
    if (!start) return;
    this.ports.dcBreaker?.noteInboundAccepted(fromNodeId);
    this.ports.startPeerInitiatedDc(fromNodeId);
  }

  private refuseWake(fromNodeId: string, msg: RtcSignalMessage): boolean {
    const breaker = this.ports.dcBreaker;
    if (!breaker) return false;
    return declineIncomingWake({
      breaker,
      selfId: this.ports.identity.nodeId,
      fromNodeId,
      msg,
      send: (signal) => this.sendRtcSignal(fromNodeId, signal),
    });
  }

  acceptSignedRtcWake(fromNodeId: string, msg: RtcSignalMessage, wake: RtcWakeFields): boolean {
    if (!isRtcWakeDomain(wake.domain)) return false;
    if (wake.from.toLowerCase() !== fromNodeId.toLowerCase()) return false;
    if (wake.to.toLowerCase() !== this.ports.identity.nodeId.toLowerCase()) return false;
    const session = peerRtcSession(wake.from, wake.to);
    if (wake.rtcSession.toLowerCase() !== session.toLowerCase()) return false;
    if (msg.rtcSession && msg.rtcSession.toLowerCase() !== session.toLowerCase()) return false;
    if (Math.abs(this.ports.scheduler.now() - wake.issued_at) > RTC_WAKE_MAX_SKEW_MS) return false;
    if (!this.ports.isTrusted(wake.from)) return false;
    const cert = this.ports.userStore.getCert(wake.from);
    if (!cert) return false;
    let edPk: Uint8Array;
    try {
      edPk = decodeCertificate(cert.certificateBytes).ed_pk;
    } catch {
      return false;
    }
    if (!isCanonicalRtcWakeNonce(wake.nonce)) return false;
    if (!verifyRtcWakeSignature(wake, edPk)) return false;
    return this.rememberRtcWakeNonce(fromNodeId, wake.nonce, wake.issued_at);
  }

  rememberRtcWakeNonce(fromNodeId: string, nonce: string, issuedAt: number): boolean {
    const from = fromNodeId.toLowerCase();
    let peer = this.rtcWakeNonces.get(from);
    if (!peer) {
      peer = new Map();
      this.rtcWakeNonces.set(from, peer);
    }
    this.pruneRtcWakeNonces(peer);
    if (peer.has(nonce)) return false;
    if (peer.size >= PEER_RTC_WAKE_NONCE_CACHE) return false;
    peer.set(nonce, issuedAt + RTC_WAKE_MAX_SKEW_MS);
    return true;
  }

  pruneRtcWakeNonces(peer: Map<string, number>): void {
    const now = this.ports.scheduler.now();
    for (const [nonce, exp] of peer) {
      if (now > exp) peer.delete(nonce);
    }
  }

  ensureIncomingWakeGate(fromNodeId: string): IncomingWakeGate {
    let gate = this.incomingWakeGate.get(fromNodeId);
    if (!gate) {
      gate = {
        nextEligibleAt: 0,
        verifyTokens: PEER_RTC_WAKE_VERIFY_BURST,
        verifyRefillAt: 0,
      };
      this.incomingWakeGate.set(fromNodeId, gate);
    }
    return gate;
  }

  consumeWakeVerifyToken(gate: IncomingWakeGate, now: number): boolean {
    const interval = PEER_RTC_WAKE_VERIFY_WINDOW_MS / PEER_RTC_WAKE_VERIFY_BURST;
    if (!(interval > 0)) return false;
    if (gate.verifyRefillAt <= 0) {
      gate.verifyTokens = PEER_RTC_WAKE_VERIFY_BURST;
      gate.verifyRefillAt = now;
    } else if (now > gate.verifyRefillAt) {
      const add = Math.floor((now - gate.verifyRefillAt) / interval);
      if (add > 0) {
        gate.verifyTokens = Math.min(PEER_RTC_WAKE_VERIFY_BURST, gate.verifyTokens + add);
        gate.verifyRefillAt += add * interval;
      }
    }
    if (gate.verifyTokens < 1) return false;
    gate.verifyTokens -= 1;
    return true;
  }

  ensureWakeGate(peerNodeId: string): WakeGate {
    let gate = this.wakeGate.get(peerNodeId);
    if (!gate) {
      gate = { inflight: false, nextEligibleAt: 0, deferredAbort: null };
      this.wakeGate.set(peerNodeId, gate);
    }
    return gate;
  }

  abortDeferredRtcWakes(): void {
    for (const gate of this.wakeGate.values()) {
      this.disarmDeferredRtcWake(gate);
    }
  }

  disarmDeferredRtcWake(gate: WakeGate): void {
    gate.deferredAbort?.abort();
    gate.deferredAbort = null;
  }

  armDeferredRtcWake(peerNodeId: string, gate: WakeGate): void {
    if (gate.deferredAbort || this.ports.stopped()) return;
    const delay = Math.max(0, gate.nextEligibleAt - this.ports.scheduler.now());
    const abort = new AbortController();
    gate.deferredAbort = abort;
    const onStop = () => abort.abort();
    this.ports.stopSignal().addEventListener('abort', onStop, { once: true });
    void this.ports.scheduler.sleep(delay, abort.signal).then(
      () => {
        this.ports.stopSignal().removeEventListener('abort', onStop);
        if (gate.deferredAbort === abort) gate.deferredAbort = null;
        if (this.ports.stopped()) return;
        gate.nextEligibleAt = Math.min(gate.nextEligibleAt, this.ports.scheduler.now());
        this.dispatchRtcWake(peerNodeId);
      },
      () => {
        this.ports.stopSignal().removeEventListener('abort', onStop);
        if (gate.deferredAbort === abort) gate.deferredAbort = null;
      }
    );
  }

  releaseRtcWakeAttempt(peerNodeId: string): void {
    const gate = this.wakeGate.get(peerNodeId);
    if (!gate) return;
    gate.inflight = false;
    this.disarmDeferredRtcWake(gate);
  }

  dispatchRtcWake(peerNodeId: string, opts?: { gated?: boolean }): void {
    if (this.ports.identity.nodeId.toLowerCase() < peerNodeId.toLowerCase()) return;
    if (this.ports.hasOpenDc(peerNodeId)) {
      this.releaseRtcWakeAttempt(peerNodeId);
      return;
    }
    if (!opts?.gated && !this.ports.shouldTryDc(peerNodeId)) {
      if (this.ports.hasDcInflight?.(peerNodeId) !== true) return;
    }
    const gate = this.ensureWakeGate(peerNodeId);
    if (gate.inflight) return;
    const now = this.ports.scheduler.now();
    if (now < gate.nextEligibleAt) {
      this.armDeferredRtcWake(peerNodeId, gate);
      return;
    }
    gate.inflight = true;
    gate.nextEligibleAt = now + PEER_RTC_WAKE_COOLDOWN_MS;
    rtcLog('signal send', { peer: peerNodeId, kind: 'wake' });
    this.sendRtcSignal(peerNodeId, {
      rtcSession: peerRtcSession(this.ports.identity.nodeId, peerNodeId),
      from: 'node',
      to: peerNodeId,
      sdp: encodeRtcWakeSdp({
        from: this.ports.identity.nodeId,
        to: peerNodeId,
        rtcSession: peerRtcSession(this.ports.identity.nodeId, peerNodeId),
        issuedAt: now,
        secretKey: this.ports.identity.edSecretKey,
      }),
    });
  }
}
