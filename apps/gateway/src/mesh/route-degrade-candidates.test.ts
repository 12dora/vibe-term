import { afterEach, describe, expect, test } from 'bun:test';
import { type LinkSession, type LinkStream, createInMemoryLinkPair } from '@vibeterm/shared/link';
import type { MeshRouteMode } from '@vibeterm/shared/net';
import { encodeJsonBytes } from './ctl';
import { PeerEndpointBackoff } from './peer-endpoint-backoff';
import { createPeerManagerState } from './peer-manager-state';
import type { LivePeer } from './peer-reconnect-wake';
import { RouteDegradeCoordinator, type RouteModeHolder } from './route-degrade';
import { DC_PROMOTE_BACKOFF_CAP_MS, DC_PROMOTE_BACKOFF_MS } from './route-policy';
import { claimSession } from './session-binding';
import { ImmediateScheduler } from './test-support';
import type { MeshIdentity, PeerTransportKind, PooledUplink } from './types';
import { resetWsRecheckEnvLogForTest } from './ws-recheck-policy';

const PEER = 'bb'.repeat(16);
const SELF = 'aa'.repeat(16);

type StubSession = LinkSession & { closedReason: string | null };

function fakeMode(initial: MeshRouteMode = 'auto') {
  let mode = initial;
  const listeners = new Set<(next: MeshRouteMode) => void>();
  const holder: RouteModeHolder & { set(next: MeshRouteMode): void } = {
    get: () => mode,
    set(next) {
      if (next === mode) return;
      mode = next;
      for (const fn of listeners) fn(next);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  return holder;
}

function stubSession(): StubSession {
  const row = {
    closedReason: null as string | null,
    ctl: { send: () => undefined, onMessage: () => undefined },
    close(reason?: string) {
      row.closedReason = reason ?? 'closed';
    },
    onStream: () => undefined,
    closed: new Promise<{ reason?: string }>(() => {}),
  };
  return row as unknown as StubSession;
}

function liveOf(transport: PeerTransportKind, session: LinkSession, rttMs: number | null) {
  return {
    peerNodeId: PEER,
    transport,
    session,
    rttMs,
    generation: 1,
    streams: 0,
    nonMigratable: 0,
    retiring: false,
    finishRetired: false,
  } as LivePeer;
}

/** sleep 只在 fire() 推进到期后才 resolve，用来卡住 follower 安全超时。 */
class HeldSleepScheduler extends ImmediateScheduler {
  private sleepers: Array<{ at: number; resolve: () => void }> = [];

  override sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      const row = { at: this.nowMs + ms, resolve };
      this.sleepers.push(row);
      signal?.addEventListener(
        'abort',
        () => {
          this.sleepers = this.sleepers.filter((other) => other !== row);
          reject(new Error('aborted'));
        },
        { once: true }
      );
    });
  }

  fire(ms: number): void {
    this.nowMs += ms;
    const due = this.sleepers.filter((row) => row.at <= this.nowMs);
    this.sleepers = this.sleepers.filter((row) => row.at > this.nowMs);
    for (const row of due) row.resolve();
  }
}

function makeHarness(opts: { self?: string; scheduler?: ImmediateScheduler } = {}) {
  const scheduler = opts.scheduler ?? new ImmediateScheduler();
  const mode = fakeMode();
  const identity = { nodeId: opts.self ?? SELF, edSecretKey: new Uint8Array(64) } as MeshIdentity;
  const uplink = { rttMs: 14, resetBackoff() {} } as unknown as PooledUplink & {
    resetBackoff(): void;
  };
  const state = createPeerManagerState({
    identity,
    userStore: { getCert: () => ({ userId: 'user-1' }) } as never,
    uplink,
    scheduler,
    endpointBackoff: new PeerEndpointBackoff({ now: () => scheduler.now() }),
  });
  const installed: LinkSession[] = [];
  const replaced: LinkSession[] = [];
  const dispatched: LinkStream[] = [];
  const finished: Array<{ live: LivePeer; reason: string }> = [];
  const coord = new RouteDegradeCoordinator({
    state,
    mode,
    openRelay: async () => {
      const session = stubSession();
      state.live.set(PEER, liveOf('relay', session, 14));
      return session;
    },
    forceInstall: (session, peerId, transport) => {
      const prev = state.live.get(peerId);
      state.live.set(peerId, liveOf(transport, session, null));
      installed.push(session);
      if (prev && prev.session !== session) replaced.push(prev.session);
      claimSession(session, {
        role: 'live',
        peerId,
        owner: null,
        onStream: (stream) => dispatched.push(stream),
      });
      return session;
    },
    finishRetire: (live, reason) => {
      finished.push({ live, reason });
    },
    maybeUpgrade: () => undefined,
  });
  return { coord, state, mode, scheduler, installed, replaced, finished, dispatched };
}

type Harness = ReturnType<typeof makeHarness>;

function track(h: Harness, session: LinkSession, transport: PeerTransportKind) {
  return h.coord.interceptTrack({
    session,
    peerNodeId: PEER,
    transport,
    initiatedBy: SELF,
    gen: 1,
    remoteAddress: null,
    dcAttemptId: transport === 'dc' ? 'dc:1' : null,
    prev: h.state.live.get(PEER),
  });
}

function samples(h: Harness, session: LinkSession, values: number[]): void {
  for (const ms of values) h.coord.noteCandidateSample(PEER, ms, session);
}

async function degraded(relayMs: number): Promise<Harness> {
  const h = makeHarness();
  const live = liveOf('dc', stubSession(), 400);
  h.state.live.set(PEER, live);
  h.coord.onRttSample(live, 400);
  h.scheduler.nowMs += 15_000;
  h.coord.onRttSample(live, 400);
  h.coord.onRttSample(live, 400);
  await Promise.resolve();
  h.scheduler.nowMs += 2 * 60 * 1000;
  const relay = h.state.live.get(PEER);
  if (relay?.transport !== 'relay') throw new Error('expected relay live');
  relay.rttMs = relayMs;
  h.finished.length = 0;
  return h;
}

function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.log = orig;
    },
  };
}

afterEach(() => {
  delete process.env.VIBETERM_WS_RECHECK;
  resetWsRecheckEnvLogForTest();
});

describe('degraded hold keeps one candidate per transport', () => {
  test('ws 先测完装上，DC 再测完对照 live ws 被拒，不再挂降级退避', async () => {
    const h = await degraded(279);
    const ws = stubSession();
    const dc = stubSession();
    expect(track(h, ws, 'ws-secure')).toEqual({ action: 'hold' });
    expect(track(h, dc, 'dc')).toEqual({ action: 'hold' });
    expect(ws.closedReason).toBeNull();
    expect(dc.closedReason).toBeNull();

    samples(h, ws, [94, 95, 96]);
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(h.coord.isDegraded(PEER)).toBe(false);
    expect(h.coord.hasCandidate(PEER)).toBe(true);

    const logs = captureLogs();
    try {
      samples(h, dc, [200, 210, 205]);
    } finally {
      logs.restore();
    }
    expect(dc.closedReason).toBe('route-measure-reject');
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(true);
    expect(
      logs.lines.some((row) =>
        row.includes(
          `direct_candidate_reject peer=${PEER} transport=dc ms=210 live=ws-secure live_ms=96`
        )
      )
    ).toBe(true);
    expect(h.state.pathRtt.bestMs(PEER, ['ws-secure'])).toBe(94);
    expect(h.state.pathRtt.bestMs(PEER, ['dc'])).toBe(200);
    h.coord.dispose();
  });

  test('DC 先到、ws 后到：结果相同', async () => {
    const h = await degraded(279);
    const dc = stubSession();
    const ws = stubSession();
    track(h, dc, 'dc');
    track(h, ws, 'ws-secure');
    expect(dc.closedReason).toBeNull();
    samples(h, ws, [94, 95, 96]);
    samples(h, dc, [200, 210, 205]);
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(dc.closedReason).toBe('route-measure-reject');
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(true);
    h.coord.dispose();
  });

  test('后测完的候选明显更快时替换 live 直连，旧直连排空不硬退役', async () => {
    const h = await degraded(279);
    const dc = stubSession();
    const ws = stubSession();
    track(h, dc, 'dc');
    track(h, ws, 'ws-secure');
    samples(h, dc, [200, 210, 205]);
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    samples(h, ws, [94, 95, 96]);
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(h.replaced).toContain(dc);
    expect(h.finished.some((row) => row.live.session === dc)).toBe(false);
    h.coord.dispose();
  });

  test('两个都输给中继：都关掉，降级退避只挂一次', async () => {
    const h = await degraded(279);
    const dc = stubSession();
    const ws = stubSession();
    track(h, ws, 'ws-secure');
    track(h, dc, 'dc');
    samples(h, ws, [300, 300, 300]);
    expect(ws.closedReason).toBe('route-measure-reject');
    expect(h.coord.hasCandidate(PEER)).toBe(true);
    samples(h, dc, [310, 310, 310]);
    expect(dc.closedReason).toBe('route-measure-reject');
    expect(h.state.live.get(PEER)?.transport).toBe('relay');
    // 降级时挂过一次 2 min；再挂一次是 4 min，挂两次会变 8 min。
    h.scheduler.nowMs += 4 * 60 * 1000 - 1;
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(false);
    h.scheduler.nowMs += 1;
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(true);
    h.coord.dispose();
  });

  test('同 transport 的新候选只替换同 transport 的旧候选', async () => {
    const h = await degraded(279);
    const ws1 = stubSession();
    const dc = stubSession();
    const ws2 = stubSession();
    track(h, ws1, 'ws-secure');
    track(h, dc, 'dc');
    track(h, ws2, 'ws-secure');
    expect(ws1.closedReason).toBe('replaced-candidate');
    expect(dc.closedReason).toBeNull();
    h.coord.dispose();
  });

  test('promoteNow 装上测得更低的候选，关掉另一个', async () => {
    const h = await degraded(279);
    const dc = stubSession();
    const ws = stubSession();
    track(h, dc, 'dc');
    track(h, ws, 'ws-secure');
    samples(h, dc, [200]);
    samples(h, ws, [94, 95]);
    h.mode.set('direct');
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(dc.closedReason).toBe('replaced-candidate');
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    h.coord.dispose();
  });

  test('promoteNow 都没样本时取档位高的 DC', async () => {
    const h = await degraded(279);
    const dc = stubSession();
    const ws = stubSession();
    track(h, ws, 'ws-secure');
    track(h, dc, 'dc');
    h.coord.promoteHeldCandidate(PEER);
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    expect(ws.closedReason).toBe('replaced-candidate');
    h.coord.dispose();
  });

  test('pause 丢掉该对端全部候选', async () => {
    const h = await degraded(279);
    const dc = stubSession();
    const ws = stubSession();
    track(h, dc, 'dc');
    track(h, ws, 'ws-secure');
    h.coord.dropCandidates(PEER, 'paused');
    expect(dc.closedReason).toBe('paused');
    expect(ws.closedReason).toBe('paused');
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    h.coord.dispose();
  });
});

describe('DC replacing a live ws-secure must not be slower', () => {
  function wsLive(ms: number): Harness {
    const h = makeHarness();
    h.state.live.set(PEER, liveOf('ws-secure', stubSession(), ms));
    return h;
  }

  test('慢 DC 被拒，退避 60 s → 120 s → … 封顶 30 min', () => {
    const h = wsLive(94);
    let expected = DC_PROMOTE_BACKOFF_MS;
    for (let round = 0; round < 7; round += 1) {
      const dc = stubSession();
      expect(track(h, dc, 'dc')).toEqual({ action: 'hold' });
      samples(h, dc, [195]);
      expect(dc.closedReason).toBe('dc-promote-reject');
      expect(h.state.live.get(PEER)?.transport).toBe('ws-secure');
      h.scheduler.nowMs += expected - 1;
      expect(track(h, stubSession(), 'dc')).toEqual({
        action: 'reject',
        reason: 'dc-promote-backoff',
        retryAfterMs: 1,
      });
      expect(h.coord.dcPromoteCooling(PEER)).toBe(true);
      h.scheduler.nowMs += 1;
      expect(h.coord.dcPromoteCooling(PEER)).toBe(false);
      expected = Math.min(expected * 2, DC_PROMOTE_BACKOFF_CAP_MS);
    }
    h.coord.dispose();
  });

  test('DC 不慢于 ws + 10 ms 时装上并重置退避', () => {
    const h = wsLive(94);
    const slow = stubSession();
    track(h, slow, 'dc');
    samples(h, slow, [195]);
    h.scheduler.nowMs += DC_PROMOTE_BACKOFF_MS;
    const dc = stubSession();
    expect(track(h, dc, 'dc')).toEqual({ action: 'hold' });
    samples(h, dc, [100]);
    expect(h.state.live.get(PEER)?.transport).toBe('dc');
    h.state.live.set(PEER, liveOf('ws-secure', stubSession(), 94));
    const again = stubSession();
    track(h, again, 'dc');
    samples(h, again, [195]);
    h.scheduler.nowMs += DC_PROMOTE_BACKOFF_MS;
    expect(h.coord.dcPromoteCooling(PEER)).toBe(false);
    h.coord.dispose();
  });

  test('3 s 内没有样本：拒绝，ws 保持', async () => {
    const h = wsLive(94);
    const ws = h.state.live.get(PEER)?.session;
    const dc = stubSession();
    expect(track(h, dc, 'dc')).toEqual({ action: 'hold' });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(dc.closedReason).toBe('dc-promote-reject');
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    h.coord.dispose();
  });

  test('live 中继仍走宽门：DC 195 对中继 174 照样装上', () => {
    const h = makeHarness();
    h.state.live.set(PEER, liveOf('relay', stubSession(), 174));
    const dc = stubSession();
    expect(track(h, dc, 'dc')).toEqual({ action: 'hold' });
    samples(h, dc, [195]);
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    h.coord.dispose();
  });

  test('live transport 变了，退避从起步值重来', () => {
    const h = wsLive(94);
    for (let i = 0; i < 2; i += 1) {
      const dc = stubSession();
      track(h, dc, 'dc');
      samples(h, dc, [195]);
      h.scheduler.nowMs += DC_PROMOTE_BACKOFF_MS * 2;
    }
    h.state.live.set(PEER, liveOf('relay', stubSession(), 20));
    const dc = stubSession();
    track(h, dc, 'dc');
    samples(h, dc, [500]);
    expect(dc.closedReason).toBe('dc-promote-reject');
    h.scheduler.nowMs += DC_PROMOTE_BACKOFF_MS;
    expect(h.coord.dcPromoteCooling(PEER)).toBe(false);
    h.coord.dispose();
  });
});

describe('live DC rechecks ws-secure', () => {
  function dcLive(ms: number): Harness {
    const h = makeHarness();
    h.state.live.set(PEER, liveOf('dc', stubSession(), ms));
    return h;
  }

  test('ws 三个样本都明显更快：装上 ws，旧 DC 排空', () => {
    const h = dcLive(230);
    const dcSession = h.state.live.get(PEER)?.session;
    const ws = stubSession();
    expect(track(h, ws, 'ws-secure')).toEqual({ action: 'hold' });
    const logs = captureLogs();
    try {
      samples(h, ws, [95, 94, 96]);
    } finally {
      logs.restore();
    }
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(h.replaced).toContain(dcSession as LinkSession);
    expect(h.finished).toHaveLength(0);
    expect(
      logs.lines.some((row) =>
        row.includes(
          `direct_recheck peer=${PEER} from=dc to=ws-secure dc_ms=230 ws_ms=96 result=install`
        )
      )
    ).toBe(true);
    expect(h.state.pathRtt.bestMs(PEER, ['ws-secure'])).toBe(94);
    h.coord.dispose();
  });

  test('ws 不够快：关候选，DC 保持，不发 DC 冷却', () => {
    const h = dcLive(230);
    const ws = stubSession();
    track(h, ws, 'ws-secure');
    const logs = captureLogs();
    try {
      samples(h, ws, [220, 225, 221]);
    } finally {
      logs.restore();
    }
    expect(ws.closedReason).toBe('route-recheck-reject');
    expect(h.state.live.get(PEER)?.transport).toBe('dc');
    expect(h.coord.dcPromoteCooling(PEER)).toBe(false);
    expect(logs.lines.some((row) => row.includes('result=reject'))).toBe(true);
    h.coord.dispose();
  });

  test('VIBETERM_WS_RECHECK=off：live DC 时入站 ws 不持有', () => {
    process.env.VIBETERM_WS_RECHECK = 'off';
    const h = dcLive(230);
    expect(track(h, stubSession(), 'ws-secure')).toEqual({ action: 'continue' });
    h.coord.dispose();
  });

  test('live DC 还没测到 RTT：不持有', () => {
    const h = dcLive(230);
    h.state.live.get(PEER)!.rttMs = null;
    expect(track(h, stubSession(), 'ws-secure')).toEqual({ action: 'continue' });
    h.coord.dispose();
  });
});

const FOLLOWER_SELF = 'cc'.repeat(16);
const HTTP_OPEN = new TextEncoder().encode(
  JSON.stringify({ type: 'http', method: 'GET', path: '/' })
);

type CtlMsg = { t?: string; reason?: string; retryAfterMs?: number };

function ctlLog(session: LinkSession): CtlMsg[] {
  const seen: CtlMsg[] = [];
  session.ctl.onMessage((bytes) => {
    seen.push(JSON.parse(new TextDecoder().decode(bytes)) as CtlMsg);
  });
  return seen;
}

function sentLog(session: LinkSession): CtlMsg[] {
  const seen: CtlMsg[] = [];
  const send = session.ctl.send.bind(session.ctl);
  session.ctl.send = (bytes: Uint8Array) => {
    seen.push(JSON.parse(new TextDecoder().decode(bytes)) as CtlMsg);
    return send(bytes);
  };
  return seen;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('single decider: follower holds, leader judges', () => {
  function followerDc(ms: number) {
    const scheduler = new HeldSleepScheduler();
    const h = makeHarness({ self: FOLLOWER_SELF, scheduler });
    h.state.live.set(PEER, liveOf('dc', stubSession(), ms));
    return { h, scheduler };
  }

  test('follower 不 ping；leader 发 route-promoted 后装上，之后的用户流照常派发', async () => {
    const { h } = followerDc(230);
    const [local, remote] = createInMemoryLinkPair();
    const seen = ctlLog(remote);
    expect(track(h, local, 'ws-secure')).toEqual({ action: 'hold' });
    await settle();
    expect(seen.some((row) => row.t === 'ping')).toBe(false);
    expect(h.state.live.get(PEER)?.transport).toBe('dc');
    remote.ctl.send(encodeJsonBytes({ t: 'route-promoted' }));
    await settle();
    expect(h.state.live.get(PEER)?.session).toBe(local);
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    void remote.openStream(HTTP_OPEN).catch(() => undefined);
    await settle();
    expect(h.dispatched).toHaveLength(1);
    h.coord.dispose();
  });

  test('leader 拒绝即关 session：follower 丢候选，DC 保持', async () => {
    const { h } = followerDc(230);
    const dc = h.state.live.get(PEER)?.session;
    const [local, remote] = createInMemoryLinkPair();
    track(h, local, 'ws-secure');
    remote.close('route-recheck-reject');
    await local.closed;
    await settle();
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    h.coord.dispose();
  });

  test('安全超时到期只关候选，绝不照装（recheck 25 s）', async () => {
    const { h, scheduler } = followerDc(230);
    const dc = h.state.live.get(PEER)?.session;
    const [local] = createInMemoryLinkPair();
    track(h, local, 'ws-secure');
    scheduler.fire(24_999);
    await settle();
    expect(h.coord.hasCandidate(PEER)).toBe(true);
    scheduler.fire(1);
    await settle();
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    expect((await local.closed).reason).toBe('follower-timeout');
    h.coord.dispose();
  });

  test('promote-ws follower 安全超时 10 s 同样只关候选', async () => {
    const scheduler = new HeldSleepScheduler();
    const h = makeHarness({ self: FOLLOWER_SELF, scheduler });
    const ws = stubSession();
    h.state.live.set(PEER, liveOf('ws-secure', ws, 94));
    const [local] = createInMemoryLinkPair();
    expect(track(h, local, 'dc')).toEqual({ action: 'hold' });
    scheduler.fire(10_000);
    await settle();
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    h.coord.dispose();
  });

  test('follower 持有中 live DC 掉了：promoteNow 装上 ws', async () => {
    const { h } = followerDc(230);
    const [local] = createInMemoryLinkPair();
    track(h, local, 'ws-secure');
    h.state.live.delete(PEER);
    h.coord.promoteHeldCandidate(PEER);
    expect(h.state.live.get(PEER)?.session).toBe(local);
    h.coord.dispose();
  });

  test('promote-ws follower 收到 leader 的 link.route-close：记同样长的退避', async () => {
    const scheduler = new HeldSleepScheduler();
    const h = makeHarness({ self: FOLLOWER_SELF, scheduler });
    h.state.live.set(PEER, liveOf('ws-secure', stubSession(), 94));
    const [local, remote] = createInMemoryLinkPair();
    expect(track(h, local, 'dc')).toEqual({ action: 'hold' });
    remote.ctl.send(
      encodeJsonBytes({ t: 'link.route-close', reason: 'dc-promote-reject', retryAfterMs: 120_000 })
    );
    await settle();
    expect(h.coord.dcPromoteCoolingMs(PEER)).toBe(120_000);
    remote.close('dc-promote-reject');
    await local.closed;
    await settle();
    expect(h.state.live.get(PEER)?.transport).toBe('ws-secure');
    expect(h.coord.dcPromoteCooling(PEER)).toBe(true);
    h.coord.dispose();
  });

  test('leader 装上 recheck 时在候选 session 上发 route-promoted', async () => {
    const h = makeHarness();
    h.state.live.set(PEER, liveOf('dc', stubSession(), 230));
    const [local, remote] = createInMemoryLinkPair();
    const seen = ctlLog(remote);
    track(h, local, 'ws-secure');
    samples(h, local, [95, 94, 96]);
    await settle();
    expect(h.state.live.get(PEER)?.session).toBe(local);
    expect(seen.some((row) => row.t === 'route-promoted')).toBe(true);
    h.coord.dispose();
  });
});

describe('live changes underneath a held candidate', () => {
  test('recheck 持有中降级到中继：对照中继结算，装上后清降级账', async () => {
    const h = makeHarness();
    const dcLiveRow = liveOf('dc', stubSession(), 230);
    h.state.live.set(PEER, dcLiveRow);
    const ws = stubSession();
    expect(track(h, ws, 'ws-secure')).toEqual({ action: 'hold' });
    h.coord.onRttSample(dcLiveRow, 230);
    h.scheduler.nowMs += 15_000;
    h.coord.onRttSample(dcLiveRow, 230);
    h.coord.onRttSample(dcLiveRow, 230);
    await Promise.resolve();
    expect(h.coord.isDegraded(PEER)).toBe(true);
    const relay = h.state.live.get(PEER);
    if (relay?.transport !== 'relay') throw new Error('expected relay live');
    relay.rttMs = 279;
    samples(h, ws, [95, 94, 96]);
    expect(h.state.live.get(PEER)?.session).toBe(ws);
    expect(h.coord.isDegraded(PEER)).toBe(false);
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(true);
    h.coord.dispose();
  });

  test('recheck 持有中降级到快中继：被拒，不挂退避', async () => {
    const h = makeHarness();
    const dcLiveRow = liveOf('dc', stubSession(), 230);
    h.state.live.set(PEER, dcLiveRow);
    const ws = stubSession();
    track(h, ws, 'ws-secure');
    h.coord.onRttSample(dcLiveRow, 230);
    h.scheduler.nowMs += 15_000;
    h.coord.onRttSample(dcLiveRow, 230);
    h.coord.onRttSample(dcLiveRow, 230);
    await Promise.resolve();
    samples(h, ws, [95, 94, 96]);
    expect(ws.closedReason).toBe('route-recheck-reject');
    expect(h.state.live.get(PEER)?.transport).toBe('relay');
    h.coord.dispose();
  });

  test('切到 direct：live DC 时的 recheck 候选关掉，DC 保持', () => {
    const h = makeHarness();
    const dc = stubSession();
    h.state.live.set(PEER, liveOf('dc', dc, 230));
    const ws = stubSession();
    track(h, ws, 'ws-secure');
    h.mode.set('direct');
    expect(ws.closedReason).toBe('route-mode');
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    h.coord.dispose();
  });

  test('degraded：一个输给中继、另一个被对端关掉，退避只挂一次', async () => {
    const h = await degraded(279);
    const ws = stubSession();
    const [dcLocal, dcRemote] = createInMemoryLinkPair();
    track(h, ws, 'ws-secure');
    track(h, dcLocal, 'dc');
    samples(h, ws, [300, 300, 300]);
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(false);
    dcRemote.close('peer-gone');
    await dcLocal.closed;
    await settle();
    expect(h.coord.hasCandidate(PEER)).toBe(false);
    h.scheduler.nowMs += 4 * 60 * 1000 - 1;
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(false);
    h.scheduler.nowMs += 1;
    expect(h.coord.allowsOutboundDirect(PEER)).toBe(true);
    h.coord.dispose();
  });
});

describe('promote backoff reaches the peer', () => {
  test('dc-promote-reject 带本次退避，dc-promote-backoff 带剩余退避', async () => {
    const h = makeHarness();
    h.state.live.set(PEER, liveOf('ws-secure', stubSession(), 94));
    const first = stubSession();
    const firstSeen = sentLog(first);
    track(h, first, 'dc');
    samples(h, first, [195]);
    await settle();
    const close = firstSeen.find((row) => row.t === 'link.route-close');
    expect(close).toEqual({
      t: 'link.route-close',
      reason: 'dc-promote-reject',
      retryAfterMs: DC_PROMOTE_BACKOFF_MS,
    });
    h.scheduler.nowMs += 20_000;
    expect(track(h, stubSession(), 'dc')).toEqual({
      action: 'reject',
      reason: 'dc-promote-backoff',
      retryAfterMs: DC_PROMOTE_BACKOFF_MS - 20_000,
    });
    const offered = stubSession();
    const offeredSeen = sentLog(offered);
    expect(
      h.coord.offerCandidate({
        session: offered,
        peerNodeId: PEER,
        transport: 'dc',
        initiatedBy: SELF,
        gen: 1,
      })
    ).toBe('rejected');
    await settle();
    expect(offeredSeen.find((row) => row.t === 'link.route-close')?.retryAfterMs).toBe(
      DC_PROMOTE_BACKOFF_MS - 20_000
    );
    h.coord.dispose();
  });

  test('live 换成 DC 时退避清零', () => {
    const h = makeHarness();
    h.state.live.set(PEER, liveOf('ws-secure', stubSession(), 94));
    for (let i = 0; i < 2; i += 1) {
      const dc = stubSession();
      track(h, dc, 'dc');
      samples(h, dc, [195]);
      h.scheduler.nowMs += DC_PROMOTE_BACKOFF_MS;
    }
    expect(h.coord.dcPromoteCooling(PEER)).toBe(true);
    h.state.live.set(PEER, liveOf('dc', stubSession(), 90));
    h.coord.onLiveChanged(PEER);
    h.state.live.set(PEER, liveOf('ws-secure', stubSession(), 94));
    expect(h.coord.dcPromoteCooling(PEER)).toBe(false);
    const dc = stubSession();
    track(h, dc, 'dc');
    samples(h, dc, [195]);
    h.scheduler.nowMs += DC_PROMOTE_BACKOFF_MS;
    expect(h.coord.dcPromoteCooling(PEER)).toBe(false);
    h.coord.dispose();
  });
});
