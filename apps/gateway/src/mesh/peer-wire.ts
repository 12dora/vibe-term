import os from 'node:os';
import type { LinkSession } from '@vibeterm/shared/link';
import { defaultScheduler } from './ctl';
import type { PathMaintainer } from './path-maintainer';
import type { PathSelector } from './path-selector';
import { bindRelayCapabilityRearm } from './peer-capability-change';
import { DcRerollCoordinator } from './peer-dc-reroll';
import type { DcUpgradeCoordinator } from './peer-dc-upgrade';
import { PeerDialer } from './peer-dialer';
import { PeerLinkDrain } from './peer-link-drain';
import { PeerLinkWaiters } from './peer-link-waiters';
import { PeerLiveRegistry } from './peer-live-registry';
import {
  PEER_CONNECT_TIMEOUT_MS,
  PEER_IDLE_MS,
  PEER_MAX_CONCURRENT_STREAMS,
  type PeerManagerState,
} from './peer-manager-state';
import type { PeerManagerOptions } from './peer-manager-types';
import { sendPeerCtlQuiet } from './peer-path-view';
import { hasOpenDcPath, openPathOfTransport, openPathsOf } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import { RtcWakeGate } from './peer-rtc-wake';
import { PeerServer } from './peer-server';
import { PeerStatusSync } from './peer-status-sync';
import { wirePathParts } from './peer-wire-paths';
import { sharedDirectDialLimiter } from './peer-ws-race';
import type { RtcSignalListener } from './rtc/ice';
import type { MeshIdentity, MeshScheduler } from './types';
import { defaultPeerWsFactory } from './ws-open-race';

export type PeerWireHooks = {
  requireTrusted: (nodeId: string) => void;
  isTrusted: (nodeId: string) => boolean;
  getLink: (nodeId: string) => Promise<LinkSession>;
  handlePeerCtl: (live: LivePeer, bytes: Uint8Array) => void;
  notifyPeerEndpointsChanged: (nodeId?: string) => void;
  nextDcAttemptId: () => string;
  armDcUpgradeRetry: (nodeId: string) => void;
  cancelDcUpgradeRetry: (nodeId: string) => void;
  ensureIncomingWakeGate: (nodeId: string) => ReturnType<RtcWakeGate['ensureIncomingWakeGate']>;
  dispatchRtcWake: (peerNodeId: string, opts?: { gated?: boolean }) => void;
  releaseRtcWakeAttempt: (peerNodeId: string) => void;
  signalingFor: (peerNodeId: string) => ReturnType<RtcWakeGate['signalingFor']>;
  /** 选路换了 live（A15）：入口转发迁移可续传的长流。 */
  onLiveSwitched?: (peerId: string, prev: LivePeer, next: LivePeer) => void;
};

export type PeerCollaborators = {
  selector: PathSelector;
  maintainer: PathMaintainer;
  dcUpgrade: DcUpgradeCoordinator;
  rtcWake: RtcWakeGate;
  statusSync: PeerStatusSync;
  waiters: PeerLinkWaiters;
  drain: PeerLinkDrain;
  reroll: DcRerollCoordinator;
  registry: PeerLiveRegistry;
  dialer: PeerDialer;
  server: PeerServer | null;
};

export function wrapPeerScheduler(opts: PeerManagerOptions): MeshScheduler {
  const inner = opts.scheduler ?? defaultScheduler();
  if (!opts.now) return inner;
  const now = opts.now;
  return {
    now,
    sleep: inner.sleep.bind(inner),
    interval: inner.interval.bind(inner),
  };
}

type WireCtx = {
  opts: PeerManagerOptions;
  state: PeerManagerState;
  identity: MeshIdentity;
  scheduler: MeshScheduler;
  rtcListeners: Map<string, Set<RtcSignalListener>>;
  dispatchHttp: () => import('./types').DispatchHttp | undefined;
  hooks: PeerWireHooks;
  parts: PeerCollaborators;
};

/** rtc 信令走对端的非 DC 路径（live 优先），都没有时走 uplink。 */
function ctlPathFor(state: PeerManagerState, nodeId: string): LivePeer | undefined {
  const live = state.live.get(nodeId);
  if (live && live.transport !== 'dc') return live;
  return openPathsOf(state, nodeId).find((row) => row.transport !== 'dc');
}

function wireRtcWake(ctx: WireCtx): void {
  const { opts, state, identity, scheduler, rtcListeners, hooks, parts } = ctx;
  parts.rtcWake = new RtcWakeGate({
    identity,
    userStore: opts.userStore,
    scheduler,
    sendRtcSignal: (peerNodeId, msg) => parts.rtcWake.sendRtcSignal(peerNodeId, msg),
    dcCapable: (nodeId) => parts.dialer.dcCapable(nodeId),
    dcBreaker: parts.dcUpgrade.dcBreaker,
    startPeerInitiatedDc: (nodeId) => parts.dialer.answerDc(nodeId),
    stopSignal: () => state.stopAbort.signal,
    stopped: () => state.stopped,
    isTrusted: (nodeId) => hooks.isTrusted(nodeId),
    ctlPathFor: (nodeId) => ctlPathFor(state, nodeId),
    hasOpenDc: (nodeId) => hasOpenDcPath(state, nodeId),
    shouldTryDc: (nodeId) => parts.dialer.shouldTryDc(nodeId),
    rtcListeners: () => rtcListeners,
    rtcInbox: () => state.rtcInbox,
    hasDcInflight: (nodeId) => parts.dialer.hasDcInflight(nodeId),
    sendPeerCtl: (live, payload) => sendPeerCtlQuiet(live as LivePeer, payload),
    uplinkSendCtl: (payload) => state.uplink.sendCtl(payload),
  });
}

function wireStatusDrainReroll(ctx: WireCtx): void {
  const { opts, state, hooks, parts } = ctx;
  parts.statusSync = new PeerStatusSync(state, {
    keyLogApplier: opts.keyLogApplier,
    statusProvider: opts.statusProvider,
    deps: {
      sendPeerCtl: (live, msg) => sendPeerCtlQuiet(live, msg),
      notifyPeerEndpointsChanged: (nodeId) => hooks.notifyPeerEndpointsChanged(nodeId),
      onPeerCapabilitiesChanged: (nodeId) => parts.dcUpgrade.onPeerCapabilitiesChanged(nodeId),
      listenPort: () => parts.server?.port,
    },
  });
  parts.waiters = new PeerLinkWaiters(state);
  parts.drain = new PeerLinkDrain(state, {
    sendPeerCtl: (live, msg) => sendPeerCtlQuiet(live, msg),
    extraHelloCaps: () => parts.reroll.helloCaps(),
    noteHelloCaps: (live, caps) => parts.reroll.noteHelloCaps(live, caps),
    onRerollRequest: (live, msg) => parts.reroll.handlePeerRequest(live, msg),
    evaluate: (nodeId, lost) => parts.selector.evaluate(nodeId, lost),
    pathsChanged: (nodeId, hadOpenDc) => parts.registry.pathsChanged(nodeId, hadOpenDc),
  });
  parts.reroll = new DcRerollCoordinator(state, {
    breakerAllows: (nodeId) => parts.dcUpgrade.dcBreaker.shouldTry(nodeId).allow,
    hasDcInflight: (nodeId) => parts.dialer.hasDcInflight(nodeId),
    hasWsRerollInflight: (nodeId) => parts.dialer.hasWsRerollInflight(nodeId),
    dcCapable: (nodeId) => parts.dialer.dcCapable(nodeId),
    dialReroll: (nodeId, rerollOpts) => parts.dialer.dialDcReroll(nodeId, rerollOpts),
    answererAllows: (nodeId, allowOpts) =>
      parts.dcUpgrade.dcBreaker.shouldAcceptAnswer(nodeId, undefined, allowOpts),
    noteAnswerAccepted: (nodeId) => {
      parts.dcUpgrade.dcBreaker.noteInboundAccepted(nodeId);
      parts.dcUpgrade.dcBreaker.noteAnswerAccepted(nodeId);
    },
    sendRtcSignal: (peerNodeId, msg) => parts.rtcWake.sendRtcSignal(peerNodeId, msg),
  });
}

/** 对端全部路径拆光后的每对端选路状态（选择器滞回、补路径退避、活跃度、评分记忆）。 */
export function forgetPeerPaths(
  parts: Pick<PeerCollaborators, 'selector' | 'maintainer'>,
  state: PeerManagerState,
  nodeId: string
): void {
  parts.selector.forget(nodeId);
  parts.maintainer.forget(nodeId);
  state.peerActivity.delete(nodeId);
  state.bestScores.forget(nodeId);
}

function wireRegistry(ctx: WireCtx): void {
  const { opts, state, hooks, parts } = ctx;
  parts.registry = new PeerLiveRegistry(state, {
    idleMs: opts.idleMs ?? PEER_IDLE_MS,
    maxConcurrentStreams: opts.maxConcurrentStreams ?? PEER_MAX_CONCURRENT_STREAMS,
    sessionStore: opts.sessionStore,
    dispatchHttp: () => ctx.dispatchHttp(),
    wsServer: opts.wsServer,
    onGatewaySession: opts.onGatewaySession ?? null,
    onGatewaySessionClose: opts.onGatewaySessionClose ?? null,
    onLinkInfo: opts.onLinkInfo ?? null,
    deps: {
      dcBreaker: parts.dcUpgrade.dcBreaker,
      sendPeerCtl: (live, msg) => sendPeerCtlQuiet(live, msg),
      handlePeerCtl: (live, bytes) => hooks.handlePeerCtl(live, bytes),
      sendPeerStatus: (live) => parts.statusSync.sendPeerStatus(live),
      sendLinkHello: (live) => parts.drain.sendLinkHello(live),
      restartQuiesce: (live) => parts.drain.restartQuiesce(live),
      clearDirectFailure: (nodeId) => parts.dialer.clearDirectFailure(nodeId),
      retirePeer: (prev, reason) => parts.drain.retirePeer(prev, reason),
      finishRetire: (live, reason) => parts.drain.finishRetire(live, reason),
      armRetireTimer: (live, reason) => parts.drain.armRetireTimer(live, reason),
      maybeFinishRetire: (live, reason) => parts.drain.maybeFinishRetire(live, reason),
      nextDcAttemptId: () => hooks.nextDcAttemptId(),
      armDcUpgradeRetry: (nodeId) => hooks.armDcUpgradeRetry(nodeId),
      cancelDcUpgradeRetry: (nodeId) => hooks.cancelDcUpgradeRetry(nodeId),
      ensureIncomingWakeGate: (nodeId) => hooks.ensureIncomingWakeGate(nodeId),
      notifyTransport: (nodeId) => parts.waiters.notifyTransport(nodeId),
      notifyLive: (nodeId, session) => parts.waiters.notifyLive(nodeId, session),
      evaluate: (nodeId, lost) => parts.selector.evaluate(nodeId, lost),
      allowsDirect: () => parts.selector.allowsInboundDirect(),
      onPathScore: (path) => parts.reroll.onPathScore(path),
      forgetPeer: (nodeId) => forgetPeerPaths(parts, state, nodeId),
      onLiveSwitched: (peerId, prev, next) => hooks.onLiveSwitched?.(peerId, prev, next),
    },
  });
}

function wireDialerAndServer(ctx: WireCtx): void {
  const { opts, state, scheduler, hooks, parts } = ctx;
  parts.dialer = new PeerDialer(state, {
    rtc: opts.rtc ?? null,
    linkFactory: opts.linkFactory ?? null,
    wsFactory: opts.wsFactory ?? defaultPeerWsFactory(),
    connectTimeoutMs: opts.connectTimeoutMs ?? PEER_CONNECT_TIMEOUT_MS,
    dialLimiter: opts.dialLimiter ?? sharedDirectDialLimiter(),
    interfacesFn: opts.interfacesFn ?? (() => os.networkInterfaces()),
    refreshLocalInterfaces: opts.refreshLocalInterfaces ?? null,
    deps: {
      dcBreaker: parts.dcUpgrade.dcBreaker,
      registerPath: (input) => parts.registry.registerPath(input),
      requireTrusted: (nodeId) => hooks.requireTrusted(nodeId),
      getLink: (nodeId) => hooks.getLink(nodeId),
      ensureDc: (nodeId) => parts.maintainer.ensurePaths(nodeId, { only: 'dc', force: true }),
      hasOpenDc: (nodeId) => hasOpenDcPath(state, nodeId),
      hasOpenTransport: (nodeId, transport) =>
        openPathOfTransport(state, nodeId, transport) != null,
      nextDcAttemptId: () => hooks.nextDcAttemptId(),
      signalingFor: (peerNodeId) => hooks.signalingFor(peerNodeId),
      dispatchRtcWake: (peerNodeId, wakeOpts) => hooks.dispatchRtcWake(peerNodeId, wakeOpts),
      releaseRtcWakeAttempt: (peerNodeId) => hooks.releaseRtcWakeAttempt(peerNodeId),
      onLocalFingerprintChanged: () => parts.dcUpgrade.onLocalFingerprintChanged(),
      onPeerEndpointChanged: (nodeId) => parts.dcUpgrade.onPeerEndpointChanged(nodeId),
      listenPort: () => parts.server?.port,
      allowsOutboundDirect: (nodeId) => parts.selector.allowsOutboundDirect(nodeId),
      allowsInboundDirect: () => parts.selector.allowsInboundDirect(),
    },
  });
  state.uplink.setOnRelayStream((stream, from, viaRelay) => {
    void parts.dialer.acceptRelay(stream, from, viaRelay);
  });
  if (opts.startServer === false) {
    parts.server = null;
    return;
  }
  parts.server = new PeerServer({
    port: opts.peerPort,
    hostname: opts.hostname,
    scheduler,
    onAccept: (socket, remoteIp, handshakeDone) => {
      void parts.dialer.acceptDirect(
        socket,
        remoteIp === 'unknown' ? null : remoteIp,
        handshakeDone
      );
    },
  });
}

export function createPeerCollaborators(input: {
  opts: PeerManagerOptions;
  state: PeerManagerState;
  identity: MeshIdentity;
  scheduler: MeshScheduler;
  rtcListeners: Map<string, Set<RtcSignalListener>>;
  dispatchHttp: () => import('./types').DispatchHttp | undefined;
  hooks: PeerWireHooks;
}): PeerCollaborators {
  const ctx: WireCtx = { ...input, parts: {} as PeerCollaborators };
  wirePathParts({
    opts: input.opts,
    state: input.state,
    scheduler: input.scheduler,
    isTrusted: (nodeId) => input.hooks.isTrusted(nodeId),
    parts: ctx.parts,
  });
  wireRtcWake(ctx);
  wireStatusDrainReroll(ctx);
  wireRegistry(ctx);
  wireDialerAndServer(ctx);
  bindRelayCapabilityRearm((nodeId) => ctx.parts.dcUpgrade.onPeerCapabilitiesChanged(nodeId));
  return ctx.parts;
}
