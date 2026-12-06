import type { LinkSession, LinkStream } from '@vibeterm/shared/link';
import { classifyPeerReach } from './address-class';
import { PATH_REFUSED_MS, isDirectTransport } from './path-policy';
import {
  UnstableDcBackoff,
  type UnstableHealthyTimers,
  armUnstableHealthyTimer,
  clearUnstableHealthyTimer,
  noteLiveDcProof,
} from './peer-dc-proof';
import { attachPathBinding, buildPath } from './peer-live-bind';
import type { PeerInboundStreamHost } from './peer-live-inbound';
import { armPeerPing, shouldEmitPeerRtt } from './peer-live-ping';
import type {
  PeerLiveRegistryDeps,
  PeerLiveRegistryOptions,
  RegisterPathInput,
} from './peer-live-types';
export type {
  PeerLiveRegistryDeps,
  PeerLiveRegistryOptions,
  RegisterPath,
  RegisterPathInput,
} from './peer-live-types';
import type { PathSwitchReason } from './path-selector';
import {
  PEER_DC_IDLE_MS,
  PEER_PING_INTERVAL_MS,
  type PeerManagerState,
  isPeerTrusted,
  lookupPeerRttMsForLink,
  measurePingRttMs,
  peerStale,
} from './peer-manager-state';
import { type PathLossHost, dropAllPaths, losePath } from './peer-path-loss';
import {
  addStandby,
  allPathsOf,
  hasOpenDcPath,
  ownsPath,
  peerMultiPathCapable,
  peerStreamCount,
} from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import { quiet } from './peer-ws-race';
import { getRelayDialBreaker } from './relay-dial-breaker';
import { closeRouteSession } from './route-decline';
import { flushDialFailed } from './rtc/rtc-log';
import { stampInstallMeta } from './session-binding';
import { noteLiveRelayStream } from './uplink-relay-drain';

/** 路径登记、心跳、评分与对端级空闲；选哪条做 live 由 PathSelector 决定。 */
export class PeerLiveRegistry {
  private readonly state: PeerManagerState;
  private readonly deps: PeerLiveRegistryDeps;
  private readonly idleMs: number;
  private readonly maxConcurrentStreams: number;
  private readonly onLinkInfo: PeerLiveRegistryOptions['onLinkInfo'];
  private readonly inboundHost: PeerInboundStreamHost;
  private readonly peerIdle = new Map<string, { clear(): void }>();
  private linkInfoHold = 0;
  private readonly unstableDc = new UnstableDcBackoff();
  private readonly unstableClear: UnstableHealthyTimers = new Map();

  constructor(state: PeerManagerState, opts: PeerLiveRegistryOptions) {
    this.state = state;
    this.deps = opts.deps;
    this.idleMs = opts.idleMs;
    this.maxConcurrentStreams = opts.maxConcurrentStreams;
    this.onLinkInfo = opts.onLinkInfo;
    this.inboundHost = {
      selfNodeId: state.identity.nodeId,
      dispatchHttp: opts.dispatchHttp,
      sessionStore: opts.sessionStore,
      wsServer: opts.wsServer,
      now: () => this.state.scheduler.now(),
      onGatewaySession: opts.onGatewaySession,
      onGatewaySessionClose: opts.onGatewaySessionClose,
    };
  }

  registerPath(input: RegisterPathInput): LinkSession | null {
    const { session, peerNodeId, transport } = input;
    const reject = (reason: string) => {
      quiet(() => session.close(reason));
      return null;
    };
    if (peerStale(this.state, input.gen)) return reject('stale');
    if (peerNodeId.toLowerCase() === this.state.identity.nodeId.toLowerCase()) {
      return reject('self');
    }
    if (!isPeerTrusted(this.state, peerNodeId)) return reject('not-trusted');
    if (isDirectTransport(transport) && !this.deps.allowsDirect()) {
      closeRouteSession({
        selfId: this.state.identity.nodeId,
        peerId: peerNodeId,
        session,
        reason: 'route-relay',
      });
      return null;
    }
    stampInstallMeta(session, input.meta ?? {});
    if (allPathsOf(this.state, peerNodeId).some((row) => row.session === session)) return session;
    this.attachPath(input);
    return session;
  }

  private attachPath(input: RegisterPathInput): LivePeer {
    const { session, peerNodeId } = input;
    const now = this.state.scheduler.now();
    if (allPathsOf(this.state, peerNodeId).length === 0) {
      this.state.peerActivity.set(peerNodeId, {
        linkedAt: now,
        streamAt: this.state.peerActivity.get(peerNodeId)?.streamAt ?? null,
      });
    }
    const keys = this.state.sessionKeys.get(session);
    const hadOpenDc = hasOpenDcPath(this.state, peerNodeId);
    const role = this.state.live.get(peerNodeId) ? 'standby' : 'live';
    const path = buildPath({
      session,
      peerNodeId,
      transport: input.transport,
      initiatedBy: input.initiatedBy,
      gen: input.gen,
      role,
      now,
      sendKey: keys?.sendKey,
      recvKey: keys?.recvKey,
      nextDcAttemptId: () => this.deps.nextDcAttemptId(),
    });
    if (role === 'live') this.state.live.set(peerNodeId, path);
    else addStandby(this.state, path);
    this.bindPath(path);
    this.notePathOpened(path);
    if (role === 'live' || peerMultiPathCapable(this.state, peerNodeId)) {
      this.deps.sendLinkHello(path);
    }
    this.startPing(path);
    if (role === 'live') this.onLiveChanged(peerNodeId, path);
    else this.pathsChanged(peerNodeId, hadOpenDc);
    this.deps.evaluate(peerNodeId);
    this.armPeerIdle(peerNodeId);
    return path;
  }

  private bindPath(path: LivePeer): void {
    attachPathBinding(
      {
        state: this.state,
        maxConcurrentStreams: this.maxConcurrentStreams,
        inbound: this.inboundHost,
        handlePeerCtl: (row, bytes) => this.deps.handlePeerCtl(row, bytes),
        onStreamOpened: (row, stream) => this.onLocalStream(row, stream),
        onPong: (row, echoed) => this.onPeerPong(row, echoed),
        onClosed: (row, reason) => this.losePath(row, reason),
        onRefused: (row) => this.onRefused(row),
      },
      path
    );
  }

  /** 任一 DC / ws-secure 路径接通都说明直连可用；DC 建立即记熔断成功。 */
  private notePathOpened(path: LivePeer): void {
    const peerId = path.peerNodeId;
    if (path.transport === 'relay') return;
    this.deps.clearDirectFailure(peerId);
    if (path.transport !== 'dc') return;
    this.deps.dcBreaker.noteChannelEstablished(peerId, path.dcAttemptId ?? undefined);
    flushDialFailed(peerId, { cause: 'established' });
    armUnstableHealthyTimer(this.state, this.unstableDc, this.unstableClear, path);
    this.state.lostDirect.delete(peerId);
    this.deps.cancelDcUpgradeRetry(peerId);
  }

  /**
   * live 换了（安装、切换、失去）：新 live 补发 link.hello（旧对端的 standby 没发过），
   * 通知等待者、同步状态、上报链路信息；旧 live 仍开着时把可续传的长流迁到新 live（A15）。
   */
  onLiveChanged(
    peerId: string,
    next: LivePeer | null,
    prev: LivePeer | null = null,
    reason?: PathSwitchReason
  ): void {
    if (next) {
      this.deps.sendLinkHello(next);
      this.deps.sendPeerStatus(next);
      this.deps.notifyLive(peerId, next.session);
    }
    this.deps.notifyTransport(peerId);
    if (next) this.emitLinkInfo(next);
    else this.emitOfflineLinkInfo(peerId);
    // 已收尾关闭的旧 live（断链）不迁：流自己走 failover，保留真实关闭原因与终止关闭码。
    if (next && prev && prev !== next && reason && !prev.finishRetired) {
      this.deps.onLiveSwitched?.(peerId, prev, next);
    }
  }

  /** standby 增减（不涉及 live）：唤醒等待者；打开的 DC 有无变了才上报链路信息（A13）。 */
  pathsChanged(peerId: string, hadOpenDc: boolean): void {
    this.deps.notifyTransport(peerId);
    if (hasOpenDcPath(this.state, peerId) === hadOpenDc) return;
    const live = this.state.live.get(peerId);
    if (live) this.emitLinkInfo(live);
    else this.emitOfflineLinkInfo(peerId);
  }

  private onRefused(path: LivePeer): void {
    if (!ownsPath(this.state, path)) return;
    path.refusedUntil = this.state.scheduler.now() + PATH_REFUSED_MS;
    this.deps.evaluate(path.peerNodeId);
  }

  private onLocalStream(path: LivePeer, stream: LinkStream): void {
    noteLiveRelayStream(path, stream);
    const now = this.state.scheduler.now();
    path.streams += 1;
    path.lastStreamAt = now;
    path.zeroStreamsSince = 0;
    this.noteActivity(path.peerNodeId, now);
    this.clearPeerIdle(path.peerNodeId);
    if (path.retiring) {
      path.gotQuiesceAck = false;
      path.gotPeerQuiesce = false;
      this.deps.armRetireTimer(path);
    }
    void stream.closed.then(() => this.onStreamClosed(path));
  }

  private onStreamClosed(path: LivePeer): void {
    const now = this.state.scheduler.now();
    path.streams = Math.max(0, path.streams - 1);
    path.lastStreamAt = now;
    this.noteActivity(path.peerNodeId, now);
    if (path.streams > 0) return;
    path.zeroStreamsSince = now;
    if (path.retiring) {
      this.deps.restartQuiesce(path);
      this.deps.maybeFinishRetire(path);
      if (path.retiring && !path.finishRetired) this.deps.armRetireTimer(path);
    }
    if (peerStreamCount(this.state, path.peerNodeId) === 0) this.armPeerIdle(path.peerNodeId);
  }

  private noteActivity(peerId: string, now: number): void {
    const prev = this.state.peerActivity.get(peerId);
    this.state.peerActivity.set(peerId, { linkedAt: prev?.linkedAt ?? now, streamAt: now });
  }

  startPing(path: LivePeer): void {
    armPeerPing({
      live: path,
      intervalMs: PEER_PING_INTERVAL_MS,
      schedule: (fn, ms) => this.state.scheduler.interval(fn, ms),
      owned: () => this.pingOwned(path),
      rttMs: () => lookupPeerRttMsForLink(path.session, this.state.scheduler),
      sendCtl: (msg) => this.deps.sendPeerCtl(path, msg),
      onDrop: () => this.losePath(path, 'missed-pong'),
      onMissedSlot: () => {
        if (path.rtt.unhealthy()) this.deps.evaluate(path.peerNodeId);
      },
    });
  }

  private pingOwned(path: LivePeer): boolean {
    if (!ownsPath(this.state, path)) return false;
    return !path.retiring || path.transport === 'dc';
  }

  onPeerPong(path: LivePeer, echoedSentAt?: number): void {
    path.missedPongs = 0;
    const answered = path.pingSentAt != null;
    const sample = measurePingRttMs(performance.now(), echoedSentAt, path.pingSentAt);
    path.pingSentAt = null;
    if (sample == null || !ownsPath(this.state, path)) return;
    if (answered) noteLiveDcProof(path);
    const now = this.state.scheduler.now();
    path.rtt.record(sample, now, echoedSentAt);
    path.rttMs = path.rtt.score(now);
    if (path.rttMs != null) {
      this.state.bestScores.note(path.peerNodeId, path.transport, path.rttMs, now);
      this.deps.onPathScore(path);
    }
    if (path.retiring) return;
    this.deps.evaluate(path.peerNodeId);
    if (this.state.live.get(path.peerNodeId) === path) this.maybeEmitRtt(path);
  }

  emitLinkInfo(live: LivePeer): void {
    this.emitInfo(live.peerNodeId, live);
  }

  emitOfflineLinkInfo(nodeId: string): void {
    this.emitInfo(nodeId, null);
  }

  private emitInfo(nodeId: string, live: LivePeer | null): void {
    if (this.linkInfoHold > 0) return;
    const breaker = this.deps.relayBreaker ?? getRelayDialBreaker();
    this.onLinkInfo?.({
      nodeId,
      reach: live ? classifyPeerReach(live.transport, live.remoteAddress) : null,
      transport: live?.transport ?? null,
      rttMs: live?.rttMs ?? null,
      hasOpenDc: hasOpenDcPath(this.state, nodeId),
      dcBreaker: this.deps.dcBreaker.snapshot(nodeId),
      relayBreaker: breaker.snapshot(nodeId),
    });
  }

  private maybeEmitRtt(live: LivePeer): void {
    const now = this.state.scheduler.now();
    if (!shouldEmitPeerRtt(live, now)) return;
    live.lastRttEmitAt = now;
    live.lastEmittedRttMs = live.rttMs;
    this.emitLinkInfo(live);
  }

  /** 对端级空闲：所有路径上都没有用户流满 idle 时长才整对端拆链；有 DC 路径时用 30 min。 */
  armPeerIdle(peerId: string): void {
    this.clearPeerIdle(peerId);
    if (peerStreamCount(this.state, peerId) > 0) return;
    const handle = this.state.scheduler.interval(
      () => this.checkPeerIdle(peerId),
      Math.max(1, Math.min(this.idleMs, PEER_DC_IDLE_MS))
    );
    this.peerIdle.set(peerId, handle);
  }

  private checkPeerIdle(peerId: string): void {
    if (allPathsOf(this.state, peerId).length === 0) {
      this.clearPeerIdle(peerId);
      return;
    }
    if (peerStreamCount(this.state, peerId) > 0) return;
    const activity = this.state.peerActivity.get(peerId);
    const since = Math.max(activity?.linkedAt ?? 0, activity?.streamAt ?? 0);
    const idleMs = hasOpenDcPath(this.state, peerId) ? PEER_DC_IDLE_MS : this.idleMs;
    if (this.state.scheduler.now() - since >= idleMs) this.dropPeer(peerId, 'idle');
  }

  clearPeerIdle(peerId: string): void {
    this.peerIdle.get(peerId)?.clear();
    this.peerIdle.delete(peerId);
  }

  clearUnstableStreak(peer?: string): void {
    if (peer) this.unstableDc.noteHealthy(peer);
    else this.unstableDc.clearAll();
  }

  /** 单条路径失效（关闭、心跳判死）。live 失效时立即按评分改选。 */
  losePath(path: LivePeer, reason: string): void {
    losePath(this.lossHost(), path, reason);
  }

  /** 整对端拆链：空闲、撤销、暂停、停机。 */
  dropPeer(nodeId: string, reason: string): void {
    this.linkInfoHold += 1;
    try {
      dropAllPaths(this.lossHost(), nodeId, reason);
    } finally {
      this.linkInfoHold -= 1;
    }
    this.clearPeerIdle(nodeId);
    clearUnstableHealthyTimer(this.unstableClear, nodeId);
    const next = this.state.live.get(nodeId);
    if (next) this.emitLinkInfo(next);
    else this.emitOfflineLinkInfo(nodeId);
  }

  /** 停机：清掉所有对端级定时器（含已被动断光、不在 peerIdsWithPaths 里的对端）。 */
  dispose(): void {
    for (const handle of this.peerIdle.values()) handle.clear();
    this.peerIdle.clear();
    clearUnstableHealthyTimer(this.unstableClear);
    this.unstableDc.clearAll();
  }

  private lossHost(): PathLossHost {
    return {
      state: this.state,
      deps: this.deps,
      unstableDc: this.unstableDc,
      pathsChanged: (peerId, hadOpenDc) => this.pathsChanged(peerId, hadOpenDc),
      onPeerGone: (peerId) => {
        this.clearPeerIdle(peerId);
        clearUnstableHealthyTimer(this.unstableClear, peerId);
      },
    };
  }
}
