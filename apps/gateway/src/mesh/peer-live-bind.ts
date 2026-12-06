import type { LinkSession, LinkStream } from '@vibeterm/shared/link';
import { PathRtt } from './path-estimator';
import { type PeerInboundStreamHost, handlePeerInboundStream } from './peer-live-inbound';
import type { PeerManagerState } from './peer-manager-state';
import { parseEchoedSentAt } from './peer-manager-state';
import { ownsPath } from './peer-paths';
import { parseOpenPayload } from './peer-protocol';
import type { LivePeer, PathRole } from './peer-reconnect-wake';
import {
  type InstallMeta,
  claimSession,
  markSessionDead,
  noteSessionRefusal,
  readInstallMeta,
  rememberLinkTransport,
  takeInstallRtcUnsub,
} from './session-binding';
import { classifyOpenPayload } from './stream-targets';
import type { PeerTransportKind } from './types';

/** 旧版本对端（2.21.1）在测量 / 暂存时开流即拒的 RST 文案。 */
const LEGACY_REFUSAL_REASONS = new Set(['pending-measure', 'parked']);

export type PathBindHost = {
  state: PeerManagerState;
  maxConcurrentStreams: number;
  inbound: PeerInboundStreamHost;
  handlePeerCtl: (path: LivePeer, bytes: Uint8Array) => void;
  onStreamOpened: (path: LivePeer, stream: LinkStream) => void;
  onPong: (path: LivePeer, echoedSentAt?: number) => void;
  onClosed: (path: LivePeer, reason: string) => void;
  onRefused: (path: LivePeer) => void;
};

export function buildPath(input: {
  session: LinkSession;
  peerNodeId: string;
  transport: PeerTransportKind;
  initiatedBy: string;
  gen: number;
  role: PathRole;
  now: number;
  sendKey?: Uint8Array;
  recvKey?: Uint8Array;
  nextDcAttemptId: () => string;
}): LivePeer {
  const meta = readInstallMeta(input.session);
  return {
    session: input.session,
    peerNodeId: input.peerNodeId,
    transport: input.transport,
    initiatedBy: input.initiatedBy,
    generation: input.gen,
    role: input.role,
    rtt: new PathRtt(),
    refusedUntil: 0,
    streams: 0,
    lastStreamAt: input.now,
    pingTimer: null,
    missedPongs: 0,
    lastInboundFrameAt: input.session.lastFrameAt ?? input.now,
    retiring: false,
    retireReason: 'replaced',
    retiredAt: 0,
    zeroStreamsSince: 0,
    gotQuiesceAck: false,
    gotPeerQuiesce: false,
    retireTimer: null,
    finishRetired: false,
    lastAdvertisedStatusJson: '',
    unsubRtc: takeInstallRtcUnsub(input.session),
    sendKey: input.sendKey,
    recvKey: input.recvKey,
    quiesceCapable: meta.quiesceCapable === true,
    helloSent: false,
    remoteAddress: meta.remoteAddress ?? null,
    rttMs: null,
    pingSentAt: null,
    lastRttEmitAt: 0,
    lastEmittedRttMs: null,
    linkSinceAt: input.now,
    liveSinceAt: input.role === 'live' ? input.now : 0,
    dcAttemptId: null,
    ...transportMeta(input.transport, meta, input.nextDcAttemptId),
  };
}

function transportMeta(
  transport: PeerTransportKind,
  meta: InstallMeta,
  nextDcAttemptId: () => string
): Partial<LivePeer> {
  if (transport === 'relay') return meta.viaRelay ? { viaRelay: meta.viaRelay } : {};
  if (transport !== 'dc') return {};
  return {
    dcAttemptId: meta.dcAttemptId ?? nextDcAttemptId(),
    ...(meta.dcLink ? { dcLink: meta.dcLink } : {}),
    ...(meta.rtcEpoch !== undefined ? { rtcEpoch: meta.rtcEpoch } : {}),
  };
}

/** 每条路径只挂一次：包装一次 openStream、认领一次 session、订阅一次 closed。 */
export function attachPathBinding(host: PathBindHost, path: LivePeer): void {
  const { session } = path;
  rememberLinkTransport(session, path.transport);
  const orig = session.openStream.bind(session);
  session.openStream = async (payload: Uint8Array) => {
    if (path.finishRetired) throw new Error('peer link replaced');
    if (path.streams >= host.maxConcurrentStreams) throw new Error('too-many-streams');
    const stream = await orig(payload);
    host.onStreamOpened(path, stream);
    watchRefusal(host, path, stream);
    return stream;
  };
  claimSession(session, {
    role: path.role,
    peerId: path.peerNodeId,
    owner: path,
    onStream: (stream) => acceptPathStream(host, path, stream),
    onCtl: (bytes) => onPathCtl(host, path, bytes),
  });
  void session.closed.then((info) => {
    host.onClosed(path, info?.reason ?? 'closed');
  });
}

function watchRefusal(host: PathBindHost, path: LivePeer, stream: LinkStream): void {
  void stream.closed.then((info) => {
    if (info.reason !== 'rst') return;
    const message = (info.message ?? '').trim();
    if (message === 'stale-link') {
      noteSessionRefusal(path.session, 'stale-link', path.peerNodeId);
      return;
    }
    if (LEGACY_REFUSAL_REASONS.has(message)) host.onRefused(path);
  });
}

function acceptPathStream(host: PathBindHost, path: LivePeer, stream: LinkStream): void {
  if (stream.dead) return;
  if (!ownsPath(host.state, path)) {
    stream.reset('stale-link');
    markSessionDead(path.session, path.peerNodeId);
    return;
  }
  const kind = classifyOpenPayload(stream.openPayload);
  if (kind === 'unknown' || kind === 'relay') {
    stream.reset('unknown-stream-type');
    return;
  }
  if (path.streams >= host.maxConcurrentStreams) {
    stream.reset('too-many-streams');
    return;
  }
  host.onStreamOpened(path, stream);
  handlePeerInboundStream(host.inbound, path.peerNodeId, stream);
}

function onPathCtl(host: PathBindHost, path: LivePeer, bytes: Uint8Array): void {
  if (!ownsPath(host.state, path)) return;
  if (takePong(host, path, bytes)) return;
  host.handlePeerCtl(path, bytes);
}

function takePong(host: PathBindHost, path: LivePeer, bytes: Uint8Array): boolean {
  const msg = parseOpenPayload(bytes);
  if (!msg || msg.t !== 'pong') return false;
  host.onPong(path, parseEchoedSentAt(msg.sentAt));
  return true;
}
