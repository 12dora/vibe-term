import {
  LinkMux,
  type LinkSession,
  type LinkStream,
  type ServerSocketAdapter,
  type WebSocketTransportInput,
} from '@vibeterm/shared/link';
import { type RankableIfaceAddr, addressFromIceCandidate } from './address-class';
import { parseEndpoints } from './peer-dc-upgrade';
import { noteBackgroundDcUpgradeAttempt } from './peer-dc-upgrade-gate';
import { type ForegroundDialHost, dialForeground } from './peer-dial-foreground';
import { type AcceptDeps, acceptDirectSession, acceptRelaySession } from './peer-dialer-accept';
import { dcRerollPermitted, noteDcDialFailure, registerFinishedDc } from './peer-dialer-dc-finish';
import { ensureRtcReady, finishDirectAttemptRecord, gateDcDial } from './peer-dialer-dc-gate';
import {
  dialRelayPathSession,
  forceProbeDirect,
  syncDialerFingerprint,
  syncDialerPeerEndpoints,
} from './peer-dialer-probe';
import type { PeerDialerDeps, PeerDialerOptions } from './peer-dialer-types';
import {
  type DirectAttemptRecord,
  clearedDirectAttempt,
  emptyDirectAttempt,
  winningDialInitiator,
} from './peer-direct-attempt';
import { type PeerManagerState, peerStale, throwIfPeerStopped } from './peer-manager-state';
import type { PeerLinkFactory } from './peer-manager-types';
import { type DirectDialLimiter, abortable, quiet } from './peer-ws-race';
import {
  type PeerDialInflightMode,
  type WsSecureDialHost,
  type WsSecureDialOpts,
  connectWsSecure,
  sharePeerDialInflight,
} from './peer-ws-reroll-dial';
import type { RtcPeerManager } from './rtc';
import type { RtcSignaling } from './rtc/ice';
import { rtcLog } from './rtc/rtc-log';
import type { PeerTransportKind } from './types';

export type { PeerDialerDeps, PeerDialerOptions } from './peer-dialer-types';

export class PeerDialer {
  private readonly state: PeerManagerState;
  private readonly deps: PeerDialerDeps;
  private readonly rtc: RtcPeerManager | null;
  private readonly linkFactory: PeerLinkFactory | null;
  private readonly wsFactory: (
    url: string
  ) => WebSocketTransportInput | Promise<WebSocketTransportInput>;
  private readonly connectTimeoutMs: number;
  private readonly dialLimiter: DirectDialLimiter;
  private readonly interfacesFn: () => Record<string, RankableIfaceAddr[] | undefined>;
  private readonly refreshLocalInterfaces:
    | (() => Record<string, RankableIfaceAddr[] | undefined>)
    | null;
  private localFingerprint = '';
  private readonly dcInflight = new Map<string, Promise<LinkSession | null>>();
  private readonly dcAbort = new Map<string, AbortController>();
  private readonly dcRerollPeers = new Set<string>();
  private readonly dcRemoteSdp = new Set<string>();
  private readonly wsInflight = new Map<string, Promise<LinkSession | null>>();

  constructor(state: PeerManagerState, opts: PeerDialerOptions) {
    this.state = state;
    this.deps = opts.deps;
    this.rtc = opts.rtc;
    this.linkFactory = opts.linkFactory;
    this.wsFactory = opts.wsFactory;
    this.connectTimeoutMs = opts.connectTimeoutMs;
    this.dialLimiter = opts.dialLimiter;
    this.interfacesFn = opts.interfacesFn;
    this.refreshLocalInterfaces = opts.refreshLocalInterfaces;
  }

  hasWsSecureCandidate(nodeId: string): boolean {
    if (this.deps.allowsOutboundDirect && !this.deps.allowsOutboundDirect(nodeId)) return false;
    if (this.linkFactory) return true;
    const cached = this.state.userStore.getPeer(nodeId);
    return cached ? parseEndpoints(cached.endpointsJson, this.deps.listenPort()).length > 0 : false;
  }

  dcCapable(nodeId: string): boolean {
    return (
      this.rtc?.available === true && this.state.userStore.getPeer(nodeId)?.directCapable !== false
    );
  }

  shouldTryDc(nodeId: string): boolean {
    if (this.deps.allowsOutboundDirect && !this.deps.allowsOutboundDirect(nodeId)) return false;
    return this.dcCapable(nodeId) && this.deps.dcBreaker.shouldTry(nodeId).allow;
  }

  forceDcProbe(nodeId: string): void {
    if (this.state.stopped) return;
    this.deps.dcBreaker.forceProbe(nodeId);
    if (this.state.live.get(nodeId)) this.deps.ensureDc(nodeId);
    else void this.deps.getLink(nodeId).catch(() => undefined);
  }

  hasDcInflight(nodeId: string): boolean {
    return this.dcInflight.has(nodeId);
  }

  dcInflightOf(nodeId: string): Promise<LinkSession | null> | undefined {
    return this.dcInflight.get(nodeId);
  }

  abortDcInflight(nodeId: string): void {
    this.dcAbort.get(nodeId)?.abort(new DOMException('paused', 'AbortError'));
  }

  hasWsRerollInflight(nodeId: string): boolean {
    return this.wsInflight.has(nodeId);
  }

  /** 后台补路径的单传输原语：成功的 session 已登记为路径（有 live 时进 standby）。 */
  dialPath(
    nodeId: string,
    transport: PeerTransportKind,
    opts?: { secondRelay?: boolean }
  ): Promise<LinkSession | null> {
    if (this.state.stopped) return Promise.resolve(null);
    const { generation, stopAbort } = this.state;
    if (transport === 'relay') {
      const relayOpts = { background: true, allowSecond: opts?.secondRelay === true };
      return this.dialRelayOnly(nodeId, relayOpts).catch(() => null);
    }
    if (transport === 'ws-secure') return this.dialWsPath(nodeId);
    const gate = gateDcDial({
      peer: nodeId,
      capable: this.dcCapable(nodeId),
      peerInitiated: false,
      decision: this.deps.dcBreaker.shouldTry(nodeId),
    });
    if (!gate.allow) return Promise.resolve(null);
    noteBackgroundDcUpgradeAttempt(this.deps.dcBreaker, nodeId, this.state.scheduler.now());
    return this.dialDc(nodeId, generation, stopAbort.signal, 'upgrade', false).catch(() => null);
  }

  /** 后台 ws-secure 路径：失败照样记进 directFailure，`nodes show` 能看到端点为何不通。 */
  private async dialWsPath(nodeId: string): Promise<LinkSession | null> {
    const attempt = emptyDirectAttempt(this.state.scheduler.now());
    const { generation, stopAbort } = this.state;
    const session = await this.dialWsSecure(nodeId, generation, stopAbort.signal, attempt, {
      mode: 'background',
    }).catch(() => null);
    if (session) return session;
    const rtcOn = this.rtc?.available === true;
    finishDirectAttemptRecord(this.state, nodeId, attempt, null, null, undefined, rtcOn);
    return null;
  }

  /** 对端发起的 DC（wake / 未绑定 offer）：冷却中照样应答，disabled 才拒。 */
  answerDc(nodeId: string): void {
    if (this.state.stopped || this.deps.allowsInboundDirect?.() === false) return;
    const gate = gateDcDial({
      peer: nodeId,
      capable: this.dcCapable(nodeId),
      peerInitiated: true,
      decision: this.deps.dcBreaker.shouldTry(nodeId),
    });
    if (!gate.allow) return;
    const { generation, stopAbort } = this.state;
    void this.dialDc(nodeId, generation, stopAbort.signal, 'upgrade', true).catch(() => null);
  }

  /** 直连重掷：同传输再拨一条新五元组，作为另一条路径登记。answer 仅 DC 应答侧。 */
  dialDcReroll(
    nodeId: string,
    opts?: { answer?: boolean; transport?: 'dc' | 'ws-secure' }
  ): Promise<LinkSession | null> {
    const transport = opts?.transport ?? this.state.live.get(nodeId)?.transport;
    if (transport === 'ws-secure') return this.dialWsReroll(nodeId);
    const answer = opts?.answer === true;
    if (
      !dcRerollPermitted({
        stopped: this.state.stopped,
        hasOpenDc: this.deps.hasOpenDc(nodeId),
        dcCapable: this.dcCapable(nodeId),
        answer,
        selfLower: this.state.identity.nodeId.toLowerCase(),
        peerLower: nodeId.toLowerCase(),
        breakerAllows: this.deps.dcBreaker.shouldTry(nodeId).allow,
      })
    ) {
      return Promise.resolve(null);
    }
    if (this.dcInflight.has(nodeId)) return this.dcInflight.get(nodeId) ?? Promise.resolve(null);
    this.dcRerollPeers.add(nodeId);
    const { generation, stopAbort } = this.state;
    return this.dialDc(nodeId, generation, stopAbort.signal, 'upgrade', answer).finally(() => {
      this.dcRerollPeers.delete(nodeId);
    });
  }

  /** ws-secure 重掷：只由 dial-initiator 发起，已有 ws-secure 路径时再拨一条。 */
  dialWsReroll(nodeId: string): Promise<LinkSession | null> {
    const blocked =
      this.state.stopped ||
      !this.deps.hasOpenTransport(nodeId, 'ws-secure') ||
      winningDialInitiator(this.state.identity.nodeId, nodeId) !== this.state.identity.nodeId;
    if (blocked) return Promise.resolve(null);
    const attempt = emptyDirectAttempt(this.state.scheduler.now());
    return this.dialWsSecure(nodeId, this.state.generation, this.state.stopAbort.signal, attempt, {
      mode: 'background',
    }).catch(() => null);
  }

  async forceProbe(nodeId: string, endpoints?: string[]): Promise<LinkSession | null> {
    return forceProbeDirect(this.probeCtx(), nodeId, endpoints);
  }

  syncLocalFingerprint(): void {
    syncDialerFingerprint(this.probeCtx());
  }

  syncPeerEndpointSet(nodeId: string): void {
    syncDialerPeerEndpoints(this.probeCtx(), nodeId);
  }

  private probeCtx() {
    return {
      state: this.state,
      deps: this.deps,
      rtc: this.rtc,
      fingerprint: () => this.localFingerprint,
      setFingerprint: (next: string) => {
        this.localFingerprint = next;
      },
      interfaces: () =>
        this.refreshLocalInterfaces ? this.refreshLocalInterfaces() : this.interfacesFn(),
      dialWs: this.dialWsSecure.bind(this),
    };
  }

  private rememberKeys(session: LinkSession, sendKey?: Uint8Array, recvKey?: Uint8Array): void {
    if (!sendKey || !recvKey) return;
    this.state.sessionKeys.set(session, { sendKey, recvKey });
  }

  private releaseRtcAttempt(_peerNodeId: string, unsub: (() => void) | null): void {
    unsub?.();
  }

  private async dialDc(
    nodeId: string,
    gen: number,
    signal: AbortSignal,
    mode: 'foreground' | 'upgrade',
    peerInitiated: boolean
  ): Promise<LinkSession | null> {
    const existing = this.dcInflight.get(nodeId);
    if (existing) return mode === 'foreground' ? existing : null;
    let settle!: (value: LinkSession | null) => void;
    const held = new Promise<LinkSession | null>((resolve) => {
      settle = resolve;
    });
    this.dcInflight.set(nodeId, held);
    const child = new AbortController();
    const relay = () => child.abort(signal.reason);
    if (signal.aborted) relay();
    else signal.addEventListener('abort', relay, { once: true });
    this.dcAbort.set(nodeId, child);
    try {
      const result = await this.runDialDc(nodeId, gen, child.signal, peerInitiated);
      settle(result);
      return result;
    } catch (err) {
      settle(null);
      throw err;
    } finally {
      signal.removeEventListener('abort', relay);
      if (this.dcAbort.get(nodeId) === child) this.dcAbort.delete(nodeId);
      this.dcInflight.delete(nodeId);
      this.deps.releaseRtcWakeAttempt(nodeId);
    }
  }

  private async runDialDc(
    nodeId: string,
    gen: number,
    signal: AbortSignal,
    peerInitiated: boolean
  ): Promise<LinkSession | null> {
    const rtc = this.rtc;
    if (!rtc) return null;
    const attemptId = this.deps.nextDcAttemptId();
    this.dcRemoteSdp.delete(nodeId);
    this.deps.dcBreaker.beginAttempt(nodeId, attemptId);
    const ice = rtc.currentIceConfig?.() ?? { stun: [] as string[], turn: null };
    const signaling = this.deps.signalingFor(nodeId);
    let unsub: (() => void) | null = null;
    const wrapped: RtcSignaling = {
      send: (msg) => signaling.send(msg),
      onMessage: (cb) => {
        unsub = signaling.onMessage(cb);
        return unsub;
      },
    };
    let connectP: Promise<Awaited<ReturnType<RtcPeerManager['connectToPeer']>>> | null = null;
    try {
      await ensureRtcReady(rtc);
      throwIfPeerStopped(this.state, nodeId, gen);
      connectP = rtc.connectToPeer(nodeId, wrapped, {
        attemptId,
        signal,
        onRemoteSdpApplied: () => this.dcRemoteSdp.add(nodeId),
      });
      this.deps.dispatchRtcWake(nodeId, { gated: true });
      const result = await abortable(connectP, signal);
      if (peerStale(this.state, gen)) {
        this.releaseRtcAttempt(nodeId, unsub);
        unsub = null;
        quiet(() => result.pc.close());
        throw new Error('stopped');
      }
      const session = new LinkMux(result.link, {
        role: result.role,
        logContext: { nodeId: result.peerNodeId, transport: 'dc' },
      });
      const initiatedBy =
        result.role === 'initiator' ? this.state.identity.nodeId : result.peerNodeId;
      const pair = result.pc.getSelectedCandidatePair?.();
      const remoteAddress =
        pair?.remote?.address ?? addressFromIceCandidate(pair?.remote?.candidate) ?? null;
      return registerFinishedDc({
        registerPath: this.deps.registerPath,
        gen,
        unsub,
        result,
        attemptId,
        session,
        initiatedBy,
        remoteAddress,
      });
    } catch (err) {
      const reason = noteDcDialFailure({
        stopped: this.state.stopped,
        nodeId,
        err,
        connectP,
        attemptId,
        peerInitiated,
        reroll: this.dcRerollPeers.has(nodeId),
        dcBreaker: this.deps.dcBreaker,
      });
      this.releaseRtcAttempt(nodeId, unsub);
      rtcLog('dial failed', {
        peer: nodeId,
        reason,
        stun_count: ice.stun.length,
        turn: Boolean(ice.turn),
        attempt: attemptId,
      });
      throw err;
    }
  }

  async dialRelayOnly(
    nodeId: string,
    opts?: { background?: boolean; allowSecond?: boolean }
  ): Promise<LinkSession> {
    return dialRelayPathSession(
      this.state,
      this.deps,
      (s, a, b) => this.rememberKeys(s, a, b),
      nodeId,
      opts
    );
  }

  /** 前台取链（没有 live）：DC 与 ws-secure 竞速，已知中继在线时中继并行。 */
  async dial(nodeId: string, opts?: { skipDc?: boolean }): Promise<LinkSession> {
    if (this.deps.allowsOutboundDirect?.(nodeId) === false) return this.dialRelayOnly(nodeId);
    await Promise.resolve();
    return dialForeground(this.foregroundHost(), nodeId, opts?.skipDc === true);
  }

  private foregroundHost(): ForegroundDialHost {
    return {
      state: this.state,
      deps: this.deps,
      rtcAvailable: this.rtc?.available === true,
      connectTimeoutMs: this.connectTimeoutMs,
      dcCapable: (nodeId) => this.dcCapable(nodeId),
      dcSdpApplied: (nodeId) => this.dcRemoteSdp.has(nodeId),
      dialDc: (nodeId, gen, signal) => this.dialDc(nodeId, gen, signal, 'foreground', false),
      dialWs: (nodeId, gen, signal, attempt) => this.dialWsSecure(nodeId, gen, signal, attempt),
      rememberKeys: (session, sendKey, recvKey) => this.rememberKeys(session, sendKey, recvKey),
    };
  }

  private wsHost(): WsSecureDialHost {
    return {
      state: this.state,
      linkFactory: this.linkFactory,
      wsFactory: this.wsFactory,
      connectTimeoutMs: this.connectTimeoutMs,
      dialLimiter: this.dialLimiter,
      interfacesFn: this.interfacesFn,
      listenPort: this.deps.listenPort,
      rememberKeys: (session, sendKey, recvKey) => this.rememberKeys(session, sendKey, recvKey),
      registerPath: this.deps.registerPath,
    };
  }

  private dialWsSecure(
    nodeId: string,
    gen: number,
    signal: AbortSignal,
    attempt: DirectAttemptRecord,
    opts?: WsSecureDialOpts
  ): Promise<LinkSession | null> {
    const mode: PeerDialInflightMode = opts?.mode ?? 'foreground';
    return sharePeerDialInflight(this.wsInflight, nodeId, mode, () =>
      connectWsSecure(this.wsHost(), nodeId, gen, signal, attempt, opts)
    );
  }

  async acceptDirect(socket: ServerSocketAdapter, ip: string | null, done?: () => void) {
    await acceptDirectSession(this.acceptDeps(), socket, ip, done);
  }

  async acceptRelay(stream: LinkStream, from: string, viaRelay?: string): Promise<void> {
    await acceptRelaySession(this.acceptDeps(), stream, from, viaRelay);
  }

  private acceptDeps(): AcceptDeps {
    return {
      state: this.state,
      registerPath: this.deps.registerPath,
      rememberKeys: (session, sendKey, recvKey) => this.rememberKeys(session, sendKey, recvKey),
    };
  }

  clearDirectFailure(nodeId: string): void {
    const prev = this.state.lastDirectAttempt.get(nodeId);
    if (prev) this.state.lastDirectAttempt.set(nodeId, clearedDirectAttempt(prev));
  }
}
