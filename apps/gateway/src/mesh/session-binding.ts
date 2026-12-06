import type { LinkSession, LinkStream } from '@vibeterm/shared/link';
import { encodeJsonBytes } from './ctl';
import { logLine } from './mesh-log';
import { parseEchoedSentAt } from './peer-manager-state';
import { parseOpenPayload } from './peer-protocol';
import { quiet } from './peer-ws-race';
import type { PeerTransportKind } from './types';

/** live / standby 派发入站流与 ctl；retiring 只排空在途流；dead 一律 RST stale-link。 */
export type SessionRole = 'live' | 'standby' | 'retiring' | 'dead';

export type InstallMeta = {
  remoteAddress?: string | null;
  dcAttemptId?: string | null;
  quiesceCapable?: boolean;
  rtcEpoch?: number;
  viaRelay?: string;
  unsubRtc?: (() => void) | null;
  dcLink?: { readonly proven?: boolean };
};

export type BindingHandlers = {
  role: SessionRole;
  peerId: string;
  owner: object | null;
  onStream?: (stream: LinkStream) => void;
  onCtl?: (bytes: Uint8Array) => void;
};

type Binding = {
  session: LinkSession;
  role: SessionRole;
  peerId: string;
  owner: object | null;
  onStream: ((stream: LinkStream) => void) | null;
  onCtl: ((bytes: Uint8Array) => void) | null;
  claimed: boolean;
  closedOnce: boolean;
  ctlBuf: Uint8Array[];
  streamBuf: LinkStream[];
};

const bindings = new WeakMap<LinkSession, Binding>();
const installMeta = new WeakMap<LinkSession, InstallMeta>();
const linkTransport = new WeakMap<LinkSession, PeerTransportKind>();

export function rememberInstallMeta(session: LinkSession, meta: InstallMeta): void {
  const prev = installMeta.get(session) ?? {};
  installMeta.set(session, { ...prev, ...meta });
}

/** 登记安装元数据，且不用 null / false / undefined 盖掉已经记下的字段。 */
export function stampInstallMeta(session: LinkSession, meta: InstallMeta): void {
  touchSession(session);
  rememberInstallMeta(session, {
    ...(meta.remoteAddress != null ? { remoteAddress: meta.remoteAddress } : {}),
    ...(meta.dcAttemptId != null ? { dcAttemptId: meta.dcAttemptId } : {}),
    ...(meta.quiesceCapable ? { quiesceCapable: true } : {}),
    ...(meta.rtcEpoch !== undefined ? { rtcEpoch: meta.rtcEpoch } : {}),
    ...(meta.viaRelay ? { viaRelay: meta.viaRelay } : {}),
    ...(meta.unsubRtc ? { unsubRtc: meta.unsubRtc } : {}),
    ...(meta.dcLink ? { dcLink: meta.dcLink } : {}),
  });
}

export function readInstallMeta(session: LinkSession): InstallMeta {
  return installMeta.get(session) ?? {};
}

/** 信令订阅归路径所有：取走后由路径在关闭时释放。 */
export function takeInstallRtcUnsub(session: LinkSession): (() => void) | null {
  const meta = installMeta.get(session);
  const unsub = meta?.unsubRtc ?? null;
  if (meta && unsub) installMeta.set(session, { ...meta, unsubRtc: null });
  return unsub;
}

export function rememberLinkTransport(session: LinkSession, transport: PeerTransportKind): void {
  linkTransport.set(session, transport);
}

export function transportOfLink(session: LinkSession): PeerTransportKind | null {
  return linkTransport.get(session) ?? null;
}

export function touchSession(session: LinkSession): void {
  ensure(session);
}

export function claimSession(session: LinkSession, handlers: BindingHandlers): void {
  const binding = ensure(session);
  binding.role = handlers.role;
  binding.peerId = handlers.peerId;
  binding.owner = handlers.owner;
  binding.onStream = handlers.onStream ?? null;
  binding.onCtl = handlers.onCtl ?? null;
  binding.claimed = true;
  flushCtl(binding);
  flushStreams(binding);
}

export function setSessionRole(session: LinkSession, role: SessionRole): void {
  const binding = bindings.get(session);
  if (!binding || binding.role === 'dead') return;
  binding.role = role;
}

/** 本端已不持有的 session：RST stale-link 并只关一次。 */
export function markSessionDead(session: LinkSession, peerId: string): void {
  const binding = ensure(session);
  if (binding.role === 'dead' && binding.closedOnce) return;
  binding.role = 'dead';
  binding.peerId = peerId || binding.peerId;
  binding.claimed = true;
  binding.onStream = null;
  binding.onCtl = null;
  closeOnce(binding, 'stale-link');
  flushStreams(binding);
}

/** 对端以 stale-link 拒绝本端开的流：这条 session 在对端已作废，本端也关掉。 */
export function noteSessionRefusal(session: LinkSession, reason: string, peerId = ''): void {
  if (reason !== 'stale-link') return;
  markSessionDead(session, peerId);
}

function ensure(session: LinkSession): Binding {
  const existing = bindings.get(session);
  if (existing) return existing;
  const binding = blank(session);
  bindings.set(session, binding);
  session.onStream((stream) => dispatchStream(binding, stream));
  if (typeof session.ctl?.onMessage === 'function') {
    session.ctl.onMessage((bytes) => dispatchCtl(binding, bytes));
  }
  return binding;
}

function blank(session: LinkSession): Binding {
  return {
    session,
    role: 'standby',
    peerId: '',
    owner: null,
    onStream: null,
    onCtl: null,
    claimed: false,
    closedOnce: false,
    ctlBuf: [],
    streamBuf: [],
  };
}

function dispatchStream(binding: Binding, stream: LinkStream): void {
  if (stream.dead) return;
  if (!binding.claimed) {
    binding.streamBuf.push(stream);
    return;
  }
  if (binding.role === 'dead') {
    quiet(() => stream.reset('stale-link'));
    closeOnce(binding, 'stale-link');
    return;
  }
  binding.onStream?.(stream);
}

function flushStreams(binding: Binding): void {
  const pending = binding.streamBuf.splice(0);
  for (const stream of pending) dispatchStream(binding, stream);
}

function dispatchCtl(binding: Binding, bytes: Uint8Array): void {
  if (!binding.claimed) {
    binding.ctlBuf.push(bytes);
    return;
  }
  if (binding.role === 'dead') return;
  const msg = parseOpenPayload(bytes);
  if (msg?.t === 'ping') {
    answerPing(binding, msg);
    return;
  }
  binding.onCtl?.(bytes);
}

function flushCtl(binding: Binding): void {
  const pending = binding.ctlBuf.splice(0);
  for (const bytes of pending) dispatchCtl(binding, bytes);
}

function answerPing(binding: Binding, msg: Record<string, unknown>): void {
  const sentAt = parseEchoedSentAt(msg.sentAt);
  const payload = sentAt == null ? { t: 'pong' } : { t: 'pong', sentAt };
  quiet(() => binding.session.ctl.send(encodeJsonBytes(payload)));
}

function closeOnce(binding: Binding, reason: string): void {
  if (binding.closedOnce) return;
  binding.closedOnce = true;
  if (reason === 'stale-link') {
    logLine('[mesh][peer]', `stale-link close peer=${binding.peerId}`);
  }
  quiet(() => binding.session.close(reason));
}
