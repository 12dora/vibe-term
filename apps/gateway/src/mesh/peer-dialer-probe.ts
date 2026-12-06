import type { LinkSession } from '@vibeterm/shared/link';
import { type RankableIfaceAddr, localNetworkFingerprint } from './address-class';
import { parseEndpoints } from './peer-dc-upgrade';
import { finishDirectAttemptRecord } from './peer-dialer-dc-gate';
import { type RelayRegister, openPeerRelaySession } from './peer-dialer-relay';
import type { PeerDialerDeps } from './peer-dialer-types';
import { type DirectAttemptRecord, emptyDirectAttempt } from './peer-direct-attempt';
import { canonicalEndpointSet } from './peer-endpoint-backoff';
import type { PeerManagerState } from './peer-manager-state';
import { openPathOfTransport } from './peer-paths';
import type { WsSecureDialOpts } from './peer-ws-reroll-dial';
import type { RtcPeerManager } from './rtc';
import { NodeUnreachableError } from './types';

export type DialerProbeCtx = {
  state: PeerManagerState;
  deps: PeerDialerDeps;
  rtc: RtcPeerManager | null;
  fingerprint: () => string;
  setFingerprint: (next: string) => void;
  interfaces: () => Record<string, RankableIfaceAddr[] | undefined>;
  dialWs: (
    nodeId: string,
    gen: number,
    signal: AbortSignal,
    attempt: DirectAttemptRecord,
    opts?: WsSecureDialOpts
  ) => Promise<LinkSession | null>;
};

export async function forceProbeDirect(
  ctx: DialerProbeCtx,
  nodeId: string,
  endpoints?: string[]
): Promise<LinkSession | null> {
  ctx.deps.requireTrusted(nodeId);
  if (ctx.state.stopped) throw new NodeUnreachableError(nodeId, 'peer manager stopped');
  const gen = ctx.state.generation;
  const attempt = emptyDirectAttempt(ctx.state.scheduler.now());
  const rtcOn = ctx.rtc?.available === true;
  const done = (session: LinkSession | null) =>
    finishDirectAttemptRecord(ctx.state, nodeId, attempt, session, null, undefined, rtcOn);
  try {
    const session = await ctx.dialWs(nodeId, gen, ctx.state.stopAbort.signal, attempt, {
      bypassBackoff: true,
      endpoints,
    });
    done(session);
    return session;
  } catch (err) {
    done(null);
    if (err instanceof NodeUnreachableError) throw err;
    throw new NodeUnreachableError(nodeId, err instanceof Error ? err.message : 'unreachable');
  }
}

export function syncDialerFingerprint(ctx: DialerProbeCtx): void {
  const next = localNetworkFingerprint(ctx.interfaces());
  if (ctx.fingerprint() && next !== ctx.fingerprint()) {
    ctx.state.endpointBackoff.resetAll();
    ctx.state.uplink.resetBackoff();
    ctx.deps.onLocalFingerprintChanged();
  }
  ctx.setFingerprint(next);
}

export function syncDialerPeerEndpoints(ctx: DialerProbeCtx, nodeId: string): void {
  const cached = ctx.state.userStore.getPeer(nodeId);
  const urls = cached ? parseEndpoints(cached.endpointsJson, ctx.deps.listenPort()) : [];
  const next = canonicalEndpointSet(urls);
  const prev = ctx.state.advertisedEndpointSet.get(nodeId);
  if (prev !== undefined && prev !== next) {
    ctx.state.endpointBackoff.resetNode(nodeId);
    ctx.deps.onPeerEndpointChanged(nodeId);
  }
  ctx.state.advertisedEndpointSet.set(nodeId, next);
}

type RememberKeys = (session: LinkSession, sendKey?: Uint8Array, recvKey?: Uint8Array) => void;

/** 握手完成的中继 session 由本端发起，登记为 relay 路径，viaRelay 随路径保存。 */
export function relayPathRegister(state: PeerManagerState, deps: PeerDialerDeps): RelayRegister {
  return (session, peerNodeId, gen, viaRelay) =>
    deps.registerPath({
      session,
      peerNodeId,
      transport: 'relay',
      initiatedBy: state.identity.nodeId,
      gen,
      meta: viaRelay ? { viaRelay } : {},
    });
}

/**
 * 中继路径拨号：已有打开的中继路径就直接用（`allowSecond`：选中的中继换了，照样再拨一条）；
 * 新 session 登记为路径（有 live 时进 standby）。
 */
export function dialRelayPathSession(
  state: PeerManagerState,
  deps: PeerDialerDeps,
  remember: RememberKeys,
  nodeId: string,
  opts?: { background?: boolean; allowSecond?: boolean }
): Promise<LinkSession> {
  const existing = openPathOfTransport(state, nodeId, 'relay');
  if (existing && opts?.allowSecond !== true) return Promise.resolve(existing.session);
  // allowSecond：新的一条不能再落在已有中继路径所经的中继上。
  const current = existing ? (existing.viaRelay ?? state.relayPresence?.primaryUrl()) : null;
  const exclude = current ? [current] : undefined;
  return openPeerRelaySession({
    host: state,
    nodeId,
    gen: state.generation,
    rememberKeys: remember,
    register: relayPathRegister(state, deps),
    background: opts?.background === true,
    ...(exclude ? { excludeRelays: exclude } : {}),
  });
}
