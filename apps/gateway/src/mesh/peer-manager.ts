import type { LinkSession, LinkStream } from '@vibeterm/shared/link';
import type { RtcSignalMessage } from './mesh-deps';
import {
  type PeerLinkPurpose,
  bindPausedPeerDrop,
  isNodePaused,
  peerDialRetireOf,
  retirePeerDialState,
} from './node-pause';
import type { PathMaintainer } from './path-maintainer';
import type { PathSelector } from './path-selector';
import { PathSwitchEvents, type PathSwitchListener } from './path-switch-events';
import { PeerCollaboratorHost } from './peer-collaborator-host';
import { type PeerCtlHost, handlePeerCtl, receiveRtcSignal } from './peer-ctl';
import type { DcRerollCoordinator } from './peer-dc-reroll';
import type { DcUpgradeCoordinator } from './peer-dc-upgrade';
import type { PeerDialer } from './peer-dialer';
import { winningDialInitiator } from './peer-direct-attempt';
import { PeerEndpointBackoff } from './peer-endpoint-backoff';
import { getPeerLink } from './peer-get-link';
import { type PeerLifecycleHost, startPeerManager, stopPeerManager } from './peer-lifecycle';
import type { PeerLinkDrain } from './peer-link-drain';
import type { PeerLinkWaiters } from './peer-link-waiters';
import type { PeerLiveRegistry } from './peer-live-registry';
import {
  type PeerManagerState,
  createPeerManagerState,
  isPeerTrusted,
  lookupPeerRttMsForForward,
  lookupPeerRttMsForLink,
} from './peer-manager-state';
import type { PeerLinkDetail, PeerManagerOptions } from './peer-manager-types';
import {
  listPeerReach,
  liveSessionOf,
  peerLinkDetailFromState,
  relayPresenceOfIndex,
  requirePeerAdmitted,
  viaRelayOfLive,
} from './peer-path-view';
import { hasOpenDcPath, openPathsOf, peerIdsWithPaths } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import type { RtcSignalInboxEntry, RtcWakeGate } from './peer-rtc-wake';
import type { PeerServer } from './peer-server';
import type { PeerStatusSync } from './peer-status-sync';
import { createPeerCollaborators, forgetPeerPaths, wrapPeerScheduler } from './peer-wire';
import type { RelayPresenceIndex, RelayStreamOpener } from './relay-presence-types';
import type { RtcSignalListener } from './rtc/ice';
import type { DispatchHttp, MeshIdentity, PeerReach, PeerTransportKind } from './types';
import { onRelayClientRetiring, relaySessionOwner } from './uplink-relay-drain';

export {
  KEY_LOG_STATUS_DEBOUNCE_MS,
  PEER_CONNECT_TIMEOUT_MS,
  PEER_IDLE_MS,
  PEER_LAN_DIAL_TIMEOUT_MS,
  PEER_MAX_CONCURRENT_STREAMS,
  PEER_MISSED_PONG_LIMIT,
  PEER_PING_INTERVAL_MS,
  PEER_RETIRE_MAX_MS,
  PEER_RETIRE_MIN_MS,
  PEER_RETIRE_QUIET_MS,
  PEER_WS_DIAL_STAGGER_MS,
  RTC_PEER_INBOX_MAX_MESSAGES,
} from './peer-manager-state';
export {
  PEER_DC_UPGRADE_RETRY_DELAYS_MS,
  PEER_DC_UPGRADE_RETRY_TAIL_MS,
  PEER_MAX_ENDPOINT_LENGTH,
  PEER_MAX_ENDPOINTS,
  PEER_UPGRADE_SCAN_MS,
} from './peer-dc-upgrade';
export {
  PEER_RTC_WAKE_COOLDOWN_MS,
  PEER_RTC_WAKE_NONCE_CACHE,
  PEER_RTC_WAKE_VERIFY_BURST,
  PEER_RTC_WAKE_VERIFY_WINDOW_MS,
  RTC_SIGNAL_INBOX_TTL_MS,
} from './peer-rtc-wake';
export { winningDialInitiator };
export type { PeerLinkDetail, PeerLinkFactory, PeerManagerOptions } from './peer-manager-types';

export class PeerManager extends PeerCollaboratorHost {
  readonly identity: MeshIdentity;
  private readonly state: PeerManagerState;
  private readonly dialer: PeerDialer;
  private readonly registry: PeerLiveRegistry;
  private readonly drain: PeerLinkDrain;
  private readonly waiters: PeerLinkWaiters;
  private readonly statusSync: PeerStatusSync;
  private readonly uplinkHostOf: () => string | null;
  private readonly rtcListeners = new Map<string, Set<RtcSignalListener>>();
  private readonly rtcInbox: Map<string, RtcSignalInboxEntry[]>;
  private readonly onBrowserSignal: ((msg: RtcSignalMessage, fromNodeId?: string) => void) | null;
  private readonly server: PeerServer | null;
  private dispatchHttp?: DispatchHttp;
  protected readonly dcUpgrade: DcUpgradeCoordinator;
  protected readonly rtcWake: RtcWakeGate;
  private readonly reroll: DcRerollCoordinator;
  private readonly pathSwitches = new PathSwitchEvents();
  private readonly unsubRelayRetire: () => void;
  private readonly selector: PathSelector;
  private readonly maintainer: PathMaintainer;

  constructor(opts: PeerManagerOptions) {
    super();
    const scheduler = wrapPeerScheduler(opts);
    this.state = createPeerManagerState({
      identity: opts.identity,
      userStore: opts.userStore,
      uplink: opts.uplink,
      scheduler,
      endpointBackoff:
        opts.endpointBackoff ?? new PeerEndpointBackoff({ now: () => scheduler.now() }),
    });
    this.identity = opts.identity;
    this.rtcInbox = this.state.rtcInbox;
    this.onBrowserSignal = opts.onBrowserSignal ?? null;
    this.dispatchHttp = opts.dispatchHttp;
    const uplinkHost = opts.uplinkHost;
    this.uplinkHostOf = typeof uplinkHost === 'function' ? uplinkHost : () => uplinkHost ?? null;
    const parts = createPeerCollaborators({
      opts,
      state: this.state,
      identity: this.identity,
      scheduler,
      rtcListeners: this.rtcListeners,
      dispatchHttp: () => this.dispatchHttp,
      hooks: this.wireHooks(),
    });
    this.selector = parts.selector;
    this.maintainer = parts.maintainer;
    this.dcUpgrade = parts.dcUpgrade;
    this.rtcWake = parts.rtcWake;
    this.statusSync = parts.statusSync;
    this.waiters = parts.waiters;
    this.drain = parts.drain;
    this.reroll = parts.reroll;
    this.registry = parts.registry;
    this.dialer = parts.dialer;
    this.server = parts.server;
    bindPausedPeerDrop((nodeId) => this.dropPausedPeer(nodeId));
    this.unsubRelayRetire = onRelayClientRetiring((client) => this.retireRelayPathsOn(client));
  }

  /**
   * 旧上行开始排空：骑在它上的中继路径退役（不再承接新流，live 改选到别的路径），
   * 在途流照常排空；仍活跃却没了 live 的对端立即经新上行补一条中继。
   */
  private retireRelayPathsOn(client: object): void {
    for (const peerId of peerIdsWithPaths(this.state)) {
      const rows = openPathsOf(this.state, peerId).filter(
        (row) => row.transport === 'relay' && relaySessionOwner(row.session) === client
      );
      if (rows.length === 0) continue;
      for (const row of rows) this.drain.retirePeer(row, 'replaced');
      if (this.state.stopped || !this.isTrusted(peerId) || isNodePaused(peerId)) continue;
      if (!this.state.live.get(peerId) && this.maintainer.isActive(peerId)) {
        void this.dialer.dialRelayOnly(peerId).catch(() => undefined);
      }
    }
  }

  private wireHooks() {
    return {
      requireTrusted: (nodeId: string) => this.requireTrusted(nodeId),
      isTrusted: (nodeId: string) => this.isTrusted(nodeId),
      getLink: (nodeId: string) => this.getLink(nodeId),
      handlePeerCtl: (live: LivePeer, bytes: Uint8Array) => this.handlePeerCtl(live, bytes),
      notifyPeerEndpointsChanged: (nodeId?: string) => this.notifyPeerEndpointsChanged(nodeId),
      nextDcAttemptId: () => this.nextDcAttemptId(),
      armDcUpgradeRetry: (nodeId: string) => this.armDcUpgradeRetry(nodeId),
      cancelDcUpgradeRetry: (nodeId: string) => this.cancelDcUpgradeRetry(nodeId),
      ensureIncomingWakeGate: (nodeId: string) => this.ensureIncomingWakeGate(nodeId),
      dispatchRtcWake: (peerNodeId: string, opts?: { gated?: boolean }) =>
        this.dispatchRtcWake(peerNodeId, opts),
      releaseRtcWakeAttempt: (peerNodeId: string) => this.releaseRtcWakeAttempt(peerNodeId),
      signalingFor: (peerNodeId: string) => this.signalingFor(peerNodeId),
      onLiveSwitched: (peerId: string, prev: LivePeer, next: LivePeer) =>
        this.pathSwitches.emit({
          nodeId: peerId,
          from: prev.session,
          to: next.session,
          fromTransport: prev.transport,
          toTransport: next.transport,
          urgent: prev.retiring || prev.rtt.unhealthy(),
        }),
    };
  }

  /** 订阅选路切换（A15）：入口转发据此把可续传的 ws 长流迁到新 live。 */
  onPathSwitch(listener: PathSwitchListener): () => void {
    return this.pathSwitches.subscribe(listener);
  }

  private ctlHost(): PeerCtlHost {
    return {
      identity: this.identity,
      state: this.state,
      statusSync: this.statusSync,
      registry: this.registry,
      drain: this.drain,
      dialer: this.dialer,
      reroll: this.reroll,
      dcUpgrade: this.dcUpgrade,
      sendRtcSignal: (peerNodeId, msg) => this.sendRtcSignal(peerNodeId, msg),
      rtcListeners: this.rtcListeners,
      onBrowserSignal: this.onBrowserSignal,
      isTrusted: this.isTrusted,
      startPeerInitiatedDc: (nodeId) => this.dialer.answerDc(nodeId),
      hasOpenDc: (nodeId) => hasOpenDcPath(this.state, nodeId),
      handleIncomingRtcWake: (fromNodeId, msg) => this.handleIncomingRtcWake(fromNodeId, msg),
    };
  }

  private lifecycleHost(): PeerLifecycleHost {
    return {
      state: this.state,
      server: this.server,
      dialer: this.dialer,
      dcUpgrade: this.dcUpgrade,
      statusSync: this.statusSync,
      drain: this.drain,
      registry: this.registry,
      rtcWake: this.rtcWake,
      selector: this.selector,
      maintainer: this.maintainer,
      rtcListeners: this.rtcListeners,
      refreshAdvertisedStatus: () => this.refreshAdvertisedStatus(),
      notifyPeerEndpointsChanged: (nodeId) => this.notifyPeerEndpointsChanged(nodeId),
    };
  }

  private get dcBreaker() {
    return this.dcUpgrade.dcBreaker;
  }
  get listenPort(): number | null {
    return this.server?.listening ? this.server.port : null;
  }
  bindRelayPresence(presence: RelayPresenceIndex, opener: RelayStreamOpener): void {
    this.state.relayPresence = presence;
    this.state.relayOpener = opener;
  }

  acceptInboundRelay(stream: LinkStream, fromNodeId: string, viaRelay?: string): void {
    void this.dialer.acceptRelay(stream, fromNodeId, viaRelay);
  }
  quiesceCapableOf(nodeId: string): boolean {
    return this.state.live.get(nodeId)?.quiesceCapable === true;
  }
  dropPausedPeer(nodeId: string): void {
    retirePeerDialState(peerDialRetireOf(this), nodeId, 'paused');
  }

  /** 暂停 / 撤销后清掉这个对端的选路、补路径、评分记忆、待应答信令、重掷记账与 DC 连击。 */
  forgetPathState(nodeId: string): void {
    forgetPeerPaths({ selector: this.selector, maintainer: this.maintainer }, this.state, nodeId);
    this.state.rtcInbox.delete(nodeId);
    this.state.rerolls.delete(nodeId);
    this.registry.clearUnstableStreak(nodeId);
  }

  async start(): Promise<void> {
    await startPeerManager(this.lifecycleHost());
  }

  async stop(): Promise<void> {
    this.unsubRelayRetire();
    this.pathSwitches.clear();
    await stopPeerManager(this.lifecycleHost());
  }

  getLive(nodeId: string): LinkSession | null {
    return liveSessionOf(this.state, nodeId, (id) => this.onRevoked(id));
  }
  /** 当前 live 的会话（不拨号、无副作用）。 */
  liveLinkOf(n: string): LinkSession | null {
    return this.state.live.get(n)?.session ?? null;
  }
  transportOf(n: string): PeerTransportKind | null {
    return this.state.live.get(n)?.transport ?? null;
  }
  rttOf(n: string): number | null {
    return this.state.live.get(n)?.rttMs ?? null;
  }

  rttForLink(link: LinkSession): number {
    return lookupPeerRttMsForLink(link, this.state.scheduler);
  }

  rttForNode(nodeId: string): number {
    return lookupPeerRttMsForForward(nodeId, this.state.scheduler);
  }
  viaRelayOf(n: string): string | null {
    return viaRelayOfLive(this.state.live.get(n));
  }
  relayPresenceOf(n: string): string[] | undefined {
    return relayPresenceOfIndex(this.state.relayPresence, n);
  }
  resetEndpointBackoff(nodeId: string): void {
    this.state.endpointBackoff.resetNode(nodeId);
  }
  linkDetailOf(nodeId: string): PeerLinkDetail {
    return peerLinkDetailFromState(
      this.state,
      nodeId,
      this.uplinkHostOf(),
      this.dcBreaker.snapshot(nodeId)
    );
  }
  onUplinkSwitched(): void {
    if (this.state.stopped) return;
    this.dcUpgrade.onUplinkSwitched();
  }
  forceDcProbe(nodeId: string): void {
    if (!isNodePaused(nodeId)) this.dialer.forceDcProbe(nodeId);
  }
  rerollDc(nodeId: string): boolean {
    return this.reroll.forceReroll(nodeId);
  }

  async waitForTransport(
    nodeId: string,
    kind: PeerTransportKind,
    timeoutMs: number
  ): Promise<boolean> {
    return this.waiters.waitForTransport(nodeId, kind, timeoutMs);
  }

  sessionKeysOf(nodeId: string): { sendKey: Uint8Array; recvKey: Uint8Array } | null {
    const live = this.state.live.get(nodeId);
    if (!live?.sendKey || !live.recvKey) return null;
    return { sendKey: live.sendKey, recvKey: live.recvKey };
  }

  adoptLink(
    peerNodeId: string,
    session: LinkSession,
    transport: PeerTransportKind = 'ws-secure',
    initiatedBy?: string,
    remoteAddress?: string | null
  ): LinkSession | null {
    return this.registry.registerPath({
      session,
      peerNodeId,
      transport,
      initiatedBy: initiatedBy ?? peerNodeId,
      gen: this.state.generation,
      meta: { remoteAddress: remoteAddress ?? null },
    });
  }

  receiveRtcSignal(fromNodeId: string, msg: RtcSignalMessage): void {
    receiveRtcSignal(this.ctlHost(), fromNodeId, msg);
  }
  async getLink(nodeId: string, opts?: { purpose?: PeerLinkPurpose }): Promise<LinkSession> {
    return getPeerLink(
      {
        state: this.state,
        ensureLiveForMode: (live) => this.selector.ensureLiveForMode(live),
        requireTrusted: (id) => this.requireTrusted(id),
        dialForeground: (id) => this.dialer.dial(id),
        awaitEstablishedOrDial: (id, pending) => this.waiters.awaitEstablishedOrDial(id, pending),
      },
      nodeId,
      opts
    );
  }

  onRevoked(nodeId: string): void {
    retirePeerDialState(peerDialRetireOf(this), nodeId, 'revoked');
  }

  /** 不带 nodeId：15 s 扫描，为每个活跃对端补路径；带 nodeId：对端端点变了，同步后补路径。 */
  notifyPeerEndpointsChanged(nodeId?: string): void {
    if (!nodeId) {
      this.maintainer.scanAll();
      return;
    }
    this.dialer.syncPeerEndpointSet(nodeId);
    this.maintainer.ensurePaths(nodeId);
  }

  noteRelayPresence(nodeId: string, online: boolean): boolean {
    return this.dcUpgrade.noteRelayPresence(nodeId, online);
  }

  onPeerCapabilitiesChanged(nodeId: string): void {
    this.dcUpgrade.onPeerCapabilitiesChanged(nodeId);
  }

  async forceProbe(nodeId: string, endpoints?: string[]): Promise<LinkSession | null> {
    if (isNodePaused(nodeId)) return null;
    return this.dialer.forceProbe(nodeId, endpoints);
  }

  refreshAdvertisedStatus(): void {
    this.statusSync.refreshAdvertisedStatus();
  }

  notifyKeyLogHeadChanged(): void {
    this.statusSync.notifyKeyLogHeadChanged();
  }

  listReach(): Map<string, PeerReach> {
    return listPeerReach(this.state, (id) => this.onRevoked(id));
  }

  private isTrusted = (nodeId: string): boolean => isPeerTrusted(this.state, nodeId);

  private requireTrusted(nodeId: string): void {
    requirePeerAdmitted(this.state, nodeId, (id) => this.onRevoked(id));
  }
  private handlePeerCtl(live: LivePeer, bytes: Uint8Array): void {
    handlePeerCtl(this.ctlHost(), live, bytes);
  }
}
