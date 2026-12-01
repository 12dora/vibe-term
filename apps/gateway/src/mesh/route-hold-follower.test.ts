import { afterEach, describe, expect, test } from 'bun:test';
import { type LinkSession, type LinkStream, createInMemoryLinkPair } from '@vibeterm/shared/link';
import type { MeshRouteMode } from '@vibeterm/shared/net';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserStore } from '../auth/user-store';
import { encodeJsonBytes } from './ctl';
import { PeerEndpointBackoff } from './peer-endpoint-backoff';
import { PeerManager } from './peer-manager';
import { createPeerManagerState } from './peer-manager-state';
import type { LivePeer } from './peer-reconnect-wake';
import { dummyUplink } from './peer-test-fixtures';
import { RouteDegradeCoordinator } from './route-degrade';
import {
  FOLLOWER_PROMOTE_WS_TIMEOUT_MS,
  FOLLOWER_RECHECK_TIMEOUT_MS,
} from './route-hold-candidate';
import { DC_PROMOTE_BACKOFF_MS, DC_PROMOTE_MEASURE_TIMEOUT_MS } from './route-policy';
import { claimSession } from './session-binding';
import { ImmediateScheduler, seedNodeIdentity, seedUser, waitUntil } from './test-support';
import type { MeshIdentity, PeerTransportKind, PooledUplink } from './types';
import { resetWsRecheckEnvLogForTest } from './ws-recheck-policy';

const LEADER = 'aa'.repeat(16);
const FOLLOWER = 'cc'.repeat(16);
const HTTP_OPEN = new TextEncoder().encode(
  JSON.stringify({ type: 'http', method: 'GET', path: '/' })
);

type CtlMsg = { t?: string; reason?: string; retryAfterMs?: number };

/** sleep 只在 fire() 推进到期后才 resolve：卡住测量超时与 follower 安全超时。 */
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

/** 只卡住测量超时与 follower 安全超时，其余 sleep 照常立即返回。 */
const HELD_TIMEOUTS = new Set([
  DC_PROMOTE_MEASURE_TIMEOUT_MS,
  FOLLOWER_PROMOTE_WS_TIMEOUT_MS,
  FOLLOWER_RECHECK_TIMEOUT_MS,
]);

class HeldTimeoutScheduler extends ImmediateScheduler {
  override async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (!HELD_TIMEOUTS.has(ms)) return super.sleep(ms, signal);
    await new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
        once: true,
      });
    });
  }
}

function stubSession(): LinkSession {
  return {
    ctl: { send: () => undefined, onMessage: () => undefined },
    close: () => undefined,
    onStream: () => undefined,
    closed: new Promise(() => {}),
  } as unknown as LinkSession;
}

function liveOf(
  peerId: string,
  transport: PeerTransportKind,
  session: LinkSession,
  rttMs: number | null
): LivePeer {
  return {
    peerNodeId: peerId,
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

function side(self: string, peer: string) {
  const scheduler = new HeldSleepScheduler();
  const mode = { get: (): MeshRouteMode => 'auto', subscribe: () => () => {} };
  const identity = { nodeId: self, edSecretKey: new Uint8Array(64) } as MeshIdentity;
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
  const ctl: CtlMsg[] = [];
  const dispatched: LinkStream[] = [];
  const coord = new RouteDegradeCoordinator({
    state,
    mode,
    openRelay: async () => stubSession(),
    forceInstall: (session, peerId, transport) => {
      state.live.set(peerId, liveOf(peerId, transport, session, null));
      claimSession(session, {
        role: 'live',
        peerId,
        owner: null,
        onStream: (stream) => dispatched.push(stream),
        onCtl: (bytes) => ctl.push(JSON.parse(new TextDecoder().decode(bytes)) as CtlMsg),
      });
      return session;
    },
    finishRetire: () => undefined,
    maybeUpgrade: () => undefined,
  });
  const track = (session: LinkSession, transport: PeerTransportKind) =>
    coord.interceptTrack({
      session,
      peerNodeId: peer,
      transport,
      initiatedBy: LEADER,
      gen: 1,
      remoteAddress: null,
      dcAttemptId: transport === 'dc' ? 'dc:1' : null,
      prev: state.live.get(peer),
    });
  const liveSession = () => state.live.get(peer)?.session;
  return { coord, state, scheduler, ctl, dispatched, track, liveSession, peer };
}

function pairOn(liveTransport: PeerTransportKind, leaderMs: number, followerMs: number) {
  const leader = side(LEADER, FOLLOWER);
  const follower = side(FOLLOWER, LEADER);
  leader.state.live.set(FOLLOWER, liveOf(FOLLOWER, liveTransport, stubSession(), leaderMs));
  follower.state.live.set(LEADER, liveOf(LEADER, liveTransport, stubSession(), followerMs));
  return { leader, follower };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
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

describe('leader + follower over one in-memory pair', () => {
  test('promote-ws：leader 测过装上，follower 收 route-promoted 装上，只打一行 follower 日志', async () => {
    const { leader, follower } = pairOn('ws-secure', 94, 94);
    const [onLeader, onFollower] = createInMemoryLinkPair();
    expect(follower.track(onFollower, 'dc')).toEqual({ action: 'hold' });
    const logs = captureLogs();
    try {
      expect(leader.track(onLeader, 'dc')).toEqual({ action: 'hold' });
      await settle();
    } finally {
      logs.restore();
    }
    expect(leader.liveSession()).toBe(onLeader);
    expect(follower.liveSession()).toBe(onFollower);
    expect(follower.coord.hasCandidate(LEADER)).toBe(false);
    const followerLines = logs.lines.filter((row) => row.includes(`peer=${LEADER}`));
    expect(followerLines).toHaveLength(1);
    expect(followerLines[0]).toContain(
      `direct_follower_install peer=${LEADER} kind=promote-ws transport=dc via=leader`
    );
    leader.coord.dispose();
    follower.coord.dispose();
  });

  test('recheck：leader 三个样本装上 ws，follower 跟着装上', async () => {
    const { leader, follower } = pairOn('dc', 230, 230);
    const [onLeader, onFollower] = createInMemoryLinkPair();
    expect(follower.track(onFollower, 'ws-secure')).toEqual({ action: 'hold' });
    expect(leader.track(onLeader, 'ws-secure')).toEqual({ action: 'hold' });
    for (const ms of [95, 94, 96]) leader.coord.noteCandidateSample(FOLLOWER, ms, onLeader);
    await settle();
    expect(leader.liveSession()).toBe(onLeader);
    expect(follower.liveSession()).toBe(onFollower);
    expect(follower.state.live.get(LEADER)?.transport).toBe('ws-secure');
    leader.coord.dispose();
    follower.coord.dispose();
  });

  test('route-promoted 早于 follower 持有到达：认领后重放，照样装上', async () => {
    const { leader, follower } = pairOn('ws-secure', 94, 94);
    const [onLeader, onFollower] = createInMemoryLinkPair();
    leader.track(onLeader, 'dc');
    leader.coord.noteCandidateSample(FOLLOWER, 50, onLeader);
    await settle();
    expect(leader.liveSession()).toBe(onLeader);
    expect(follower.track(onFollower, 'dc')).toEqual({ action: 'hold' });
    await settle();
    expect(follower.liveSession()).toBe(onFollower);
    expect(follower.coord.hasCandidate(LEADER)).toBe(false);
    follower.scheduler.fire(FOLLOWER_PROMOTE_WS_TIMEOUT_MS);
    await settle();
    expect(follower.liveSession()).toBe(onFollower);
    leader.coord.dispose();
    follower.coord.dispose();
  });

  test('leader 拒绝：follower 丢掉候选，live ws 保持', async () => {
    const { leader, follower } = pairOn('ws-secure', 94, 94);
    const followerWs = follower.liveSession();
    const [onLeader, onFollower] = createInMemoryLinkPair();
    follower.track(onFollower, 'dc');
    leader.track(onLeader, 'dc');
    leader.coord.noteCandidateSample(FOLLOWER, 195, onLeader);
    await settle();
    expect(leader.state.live.get(FOLLOWER)?.transport).toBe('ws-secure');
    await onFollower.closed;
    await settle();
    expect(follower.coord.hasCandidate(LEADER)).toBe(false);
    expect(follower.liveSession()).toBe(followerWs);
    leader.coord.dispose();
    follower.coord.dispose();
  });
});

describe('follower without a route-promoted', () => {
  function followerOn(liveTransport: PeerTransportKind, ms: number) {
    const follower = side(FOLLOWER, LEADER);
    follower.state.live.set(LEADER, liveOf(LEADER, liveTransport, stubSession(), ms));
    return follower;
  }

  test('2.21.0 leader 只发 link.hello：follower 认作已装上，hello 回放给 live', async () => {
    const follower = followerOn('ws-secure', 94);
    const [local, remote] = createInMemoryLinkPair();
    expect(follower.track(local, 'dc')).toEqual({ action: 'hold' });
    remote.ctl.send(encodeJsonBytes({ t: 'link.hello', caps: ['quiesce'] }));
    await settle();
    expect(follower.liveSession()).toBe(local);
    expect(follower.ctl.map((row) => row.t)).toContain('link.hello');
    follower.coord.dispose();
  });

  test('leader 在候选上开用户流：follower 装上并派发这条流', async () => {
    const follower = followerOn('ws-secure', 94);
    const [local, remote] = createInMemoryLinkPair();
    follower.track(local, 'dc');
    void remote.openStream(HTTP_OPEN).catch(() => undefined);
    await settle();
    expect(follower.liveSession()).toBe(local);
    expect(follower.dispatched).toHaveLength(1);
    follower.coord.dispose();
  });

  test('link.route-close：采纳退避后立刻关掉候选，live 掉了也不会再装', async () => {
    const follower = followerOn('ws-secure', 94);
    const [local, remote] = createInMemoryLinkPair();
    follower.track(local, 'dc');
    remote.ctl.send(
      encodeJsonBytes({ t: 'link.route-close', reason: 'dc-promote-reject', retryAfterMs: 120_000 })
    );
    await settle();
    expect(follower.coord.hasCandidate(LEADER)).toBe(false);
    expect(follower.coord.dcPromoteCoolingMs(LEADER)).toBe(120_000);
    expect((await local.closed).reason).toBe('dc-promote-reject');
    follower.state.live.delete(LEADER);
    follower.coord.promoteHeldCandidate(LEADER);
    expect(follower.liveSession()).toBeUndefined();
    follower.coord.dispose();
  });

  test('安全超时：recheck 与 promote-ws 都只关候选，live 不动', async () => {
    const recheck = followerOn('dc', 230);
    const dc = recheck.liveSession();
    const [wsLocal] = createInMemoryLinkPair();
    recheck.track(wsLocal, 'ws-secure');
    recheck.scheduler.fire(FOLLOWER_RECHECK_TIMEOUT_MS);
    await settle();
    expect(recheck.liveSession()).toBe(dc);
    expect((await wsLocal.closed).reason).toBe('follower-timeout');

    const promote = followerOn('ws-secure', 94);
    const ws = promote.liveSession();
    const [dcLocal] = createInMemoryLinkPair();
    promote.track(dcLocal, 'dc');
    promote.scheduler.fire(FOLLOWER_PROMOTE_WS_TIMEOUT_MS);
    await settle();
    expect(promote.liveSession()).toBe(ws);
    expect((await dcLocal.closed).reason).toBe('follower-timeout');
    recheck.coord.dispose();
    promote.coord.dispose();
  });

  test('follower 本端 live 掉了：promoteNow 装上，日志只一行 via=live-lost', () => {
    const follower = followerOn('ws-secure', 94);
    const [local] = createInMemoryLinkPair();
    follower.track(local, 'dc');
    follower.state.live.delete(LEADER);
    const logs = captureLogs();
    try {
      follower.coord.promoteHeldCandidate(LEADER);
    } finally {
      logs.restore();
    }
    expect(follower.liveSession()).toBe(local);
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain('via=live-lost');
    follower.coord.dispose();
  });
});

describe('leader-side logs', () => {
  test('dc_promote_reject 的日志格式', async () => {
    const leader = side(LEADER, FOLLOWER);
    leader.state.live.set(FOLLOWER, liveOf(FOLLOWER, 'ws-secure', stubSession(), 94));
    const dc = stubSession();
    leader.track(dc, 'dc');
    const logs = captureLogs();
    try {
      leader.coord.noteCandidateSample(FOLLOWER, 195, dc);
    } finally {
      logs.restore();
    }
    expect(
      logs.lines.some((row) =>
        row.includes(
          `dc_promote_reject peer=${FOLLOWER} dc_ms=195 live_ms=94 live=ws-secure backoff_ms=${DC_PROMOTE_BACKOFF_MS}`
        )
      )
    ).toBe(true);
    leader.coord.dispose();
  });

  test('recheck 持有中降级到中继再装上：打 route_switch，不打 direct_recheck', async () => {
    const leader = side(LEADER, FOLLOWER);
    const dcRow = liveOf(FOLLOWER, 'dc', stubSession(), 230);
    leader.state.live.set(FOLLOWER, dcRow);
    const ws = stubSession();
    leader.track(ws, 'ws-secure');
    leader.coord.onRttSample(dcRow, 230);
    leader.scheduler.nowMs += 15_000;
    leader.coord.onRttSample(dcRow, 230);
    leader.coord.onRttSample(dcRow, 230);
    await settle();
    leader.state.live.set(FOLLOWER, liveOf(FOLLOWER, 'relay', stubSession(), 279));
    expect(leader.coord.isDegraded(FOLLOWER)).toBe(true);
    const logs = captureLogs();
    try {
      for (const ms of [95, 94, 96]) leader.coord.noteCandidateSample(FOLLOWER, ms, ws);
    } finally {
      logs.restore();
    }
    expect(leader.liveSession()).toBe(ws);
    expect(logs.lines.some((row) => row.includes('direct_recheck'))).toBe(false);
    expect(
      logs.lines.some((row) =>
        row.includes(
          `route_switch peer=${FOLLOWER} from=relay to=ws-secure direct_ms=96 relay_ms=279`
        )
      )
    ).toBe(true);
    leader.coord.dispose();
  });
});

describe('leader installs without CandidateHold (two PeerManagers)', () => {
  const fixtures: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (fixtures.length) await fixtures.pop()?.();
  });

  test('leader 的 live 没有 RTT 直接装 DC：installLive 发 route-promoted，follower 立刻装上', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push(close);
    const store = new UserStore(db);
    seedUser(store);
    const a = seedNodeIdentity(store, 'user-1');
    const b = seedNodeIdentity(store, 'user-1');
    const [lead, follow] = a.nodeId < b.nodeId ? [a, b] : [b, a];
    const scheduler = new HeldTimeoutScheduler();
    const make = (identity: typeof a) =>
      new PeerManager({
        identity,
        userStore: store,
        uplink: dummyUplink(identity, store),
        peerPort: 0,
        startServer: false,
        scheduler,
      });
    const leaderMgr = make(lead);
    const followerMgr = make(follow);
    fixtures.push(() => leaderMgr.stop());
    fixtures.push(() => followerMgr.stop());
    type Internals = { state: { live: Map<string, { rttMs: number | null }> } };
    const liveRow = (mgr: PeerManager, id: string) => {
      const row = (mgr as unknown as Internals).state.live.get(id);
      if (!row) throw new Error('expected live row');
      return row;
    };
    const [wsL, wsF] = createInMemoryLinkPair();
    leaderMgr.adoptLink(follow.nodeId, wsL, 'ws-secure', lead.nodeId);
    followerMgr.adoptLink(lead.nodeId, wsF, 'ws-secure', lead.nodeId);
    await waitUntil(
      () => leaderMgr.quiesceCapableOf(follow.nodeId) && followerMgr.quiesceCapableOf(lead.nodeId)
    );
    liveRow(leaderMgr, follow.nodeId).rttMs = null;
    liveRow(followerMgr, lead.nodeId).rttMs = 94;

    const [dcL, dcF] = createInMemoryLinkPair();
    followerMgr.adoptLink(lead.nodeId, dcF, 'dc', lead.nodeId);
    expect(followerMgr.transportOf(lead.nodeId)).toBe('ws-secure');
    const logs = captureLogs();
    try {
      leaderMgr.adoptLink(follow.nodeId, dcL, 'dc', lead.nodeId);
      expect(leaderMgr.transportOf(follow.nodeId)).toBe('dc');
      await waitUntil(() => followerMgr.transportOf(lead.nodeId) === 'dc');
    } finally {
      logs.restore();
    }
    const installs = logs.lines.filter((row) => row.includes('direct_follower_install'));
    expect(installs).toHaveLength(1);
    expect(installs[0]).toContain('via=leader');
  });
});
