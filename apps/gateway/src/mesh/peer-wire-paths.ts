import type { LinkSession } from '@vibeterm/shared/link';
import { isNodePaused } from './node-pause';
import { PathMaintainer } from './path-maintainer';
import { PathSelector, type PathSwitchReason, defaultRouteModeHolder } from './path-selector';
import { isLiveDcProven } from './peer-dc-proof';
import { DcUpgradeCoordinator } from './peer-dc-upgrade';
import { isBackgroundDcUpgradeBlocked } from './peer-dc-upgrade-gate';
import type { PeerManagerState } from './peer-manager-state';
import type { PeerManagerOptions } from './peer-manager-types';
import { openPathsOf, peerIdsWithPaths, peerMultiPathCapable } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import { signalRouteDecline } from './route-decline';
import { rtcLog } from './rtc/rtc-log';
import { bindIceConfigRearm } from './rtc/stun-effective';
import type { MeshScheduler, PeerTransportKind } from './types';

/** 选路三件套接线时需要的其它协作者（延迟取，构造顺序无关）。 */
export type PathWireParts = {
  selector: PathSelector;
  maintainer: PathMaintainer;
  dcUpgrade: DcUpgradeCoordinator;
  registry: {
    onLiveChanged: (
      peerId: string,
      next: LivePeer | null,
      prev: LivePeer | null,
      reason: PathSwitchReason
    ) => void;
    emitLinkInfo: (live: LivePeer) => void;
    clearUnstableStreak: (nodeId?: string) => void;
  };
  drain: { retirePeer: (path: LivePeer, reason: string) => void };
  dialer: {
    dcCapable: (nodeId: string) => boolean;
    shouldTryDc: (nodeId: string) => boolean;
    hasWsSecureCandidate: (nodeId: string) => boolean;
    dcInflightOf: (nodeId: string) => Promise<unknown> | undefined;
    dialPath: (
      nodeId: string,
      transport: PeerTransportKind,
      opts?: { secondRelay?: boolean }
    ) => Promise<LinkSession | null>;
    dialRelayOnly: (nodeId: string) => Promise<LinkSession>;
  };
};

type PathWireCtx = {
  opts: PeerManagerOptions;
  state: PeerManagerState;
  scheduler: MeshScheduler;
  isTrusted: (nodeId: string) => boolean;
  parts: PathWireParts;
};

function dcPathsOf(state: PeerManagerState, nodeId?: string): LivePeer[] {
  const ids = nodeId ? [nodeId] : peerIdsWithPaths(state);
  return ids.flatMap((id) => openPathsOf(state, id).filter((row) => row.transport === 'dc'));
}

function canDialPath(ctx: PathWireCtx, nodeId: string, transport: PeerTransportKind): boolean {
  const { parts, scheduler } = ctx;
  if (transport === 'relay') return true;
  if (!parts.selector.allowsOutboundDirect(nodeId)) return false;
  if (transport === 'ws-secure') return parts.dialer.hasWsSecureCandidate(nodeId);
  const breaker = parts.dcUpgrade.dcBreaker;
  if (!parts.dialer.dcCapable(nodeId) || !breaker.shouldTry(nodeId).allow) return false;
  return !isBackgroundDcUpgradeBlocked(breaker, nodeId, scheduler.now());
}

function wireSelector(ctx: PathWireCtx): void {
  const { opts, state, parts } = ctx;
  parts.selector = new PathSelector({
    state,
    mode: opts.routeMode ?? defaultRouteModeHolder(),
    onLiveChanged: (peerId, next, prev, reason) =>
      parts.registry.onLiveChanged(peerId, next, prev, reason),
    retire: (path, reason) => parts.drain.retirePeer(path, reason),
    closeForRelayMode: (path) => {
      signalRouteDecline({
        selfId: state.identity.nodeId,
        peerId: path.peerNodeId,
        session: path.session,
        epoch: path.rtcEpoch,
      });
      parts.drain.retirePeer(path, 'route-relay');
    },
    ensurePaths: (peerId) => {
      if (parts.selector.mode() === 'relay') {
        parts.maintainer.ensurePaths(peerId, { only: 'relay', force: true });
      } else parts.maintainer.ensurePaths(peerId);
    },
    dialRelay: (peerId) => parts.dialer.dialRelayOnly(peerId).catch(() => null),
    multiPath: (peerId) => peerMultiPathCapable(state, peerId),
    isTrusted: (peerId) => ctx.isTrusted(peerId),
  });
}

function wireMaintainer(ctx: PathWireCtx): void {
  const { state, parts } = ctx;
  parts.maintainer = new PathMaintainer({
    state,
    mode: () => parts.selector.mode(),
    isTrusted: (nodeId) => ctx.isTrusted(nodeId),
    isPaused: (nodeId) => isNodePaused(nodeId),
    isLanClass: (nodeId) => parts.selector.isLanClass(nodeId),
    multiPath: (nodeId) => peerMultiPathCapable(state, nodeId),
    canDial: (nodeId, transport) => canDialPath(ctx, nodeId, transport),
    dial: (nodeId, transport, dialOpts) => parts.dialer.dialPath(nodeId, transport, dialOpts),
  });
}

function wireDcUpgrade(ctx: PathWireCtx): void {
  const { opts, state, scheduler, parts } = ctx;
  parts.dcUpgrade = new DcUpgradeCoordinator({
    scheduler,
    live: () => state.live,
    dcPaths: (nodeId) => dcPathsOf(state, nodeId),
    ensureDc: (nodeId, force) => parts.maintainer.ensurePaths(nodeId, { only: 'dc', force }),
    outboundDirectAllowed: (nodeId) => parts.selector.allowsOutboundDirect(nodeId),
    dcInflight: (nodeId) => parts.dialer.dcInflightOf(nodeId),
    shouldTryDc: (nodeId) => parts.dialer.shouldTryDc(nodeId),
    dcCapable: (nodeId) => parts.dialer.dcCapable(nodeId),
    emitLinkInfo: (live) => parts.registry.emitLinkInfo(live as LivePeer),
    log: rtcLog,
    stopped: () => state.stopped,
    stopSignal: () => state.stopAbort.signal,
    lostDirect: () => state.lostDirect,
    clearUnstableStreak: (nodeId) => parts.registry?.clearUnstableStreak(nodeId),
    peerCapability: (nodeId) => {
      const peer = opts.userStore.getPeer(nodeId);
      if (!peer) return null;
      return { version: peer.version, directCapable: peer.directCapable };
    },
    dcProven: (path) => isLiveDcProven(path as LivePeer),
  });
  bindIceConfigRearm(() => parts.dcUpgrade.onIceConfigChanged());
}

/** 选路（PathSelector）、补路径（PathMaintainer）与 DC 拨号保护（DcUpgradeCoordinator）。 */
export function wirePathParts(ctx: PathWireCtx): void {
  wireSelector(ctx);
  wireMaintainer(ctx);
  wireDcUpgrade(ctx);
}
