import { afterEach, describe, expect, test } from 'bun:test';
import type { LinkSession } from '@vibeterm/shared/link';
import type { NodeSessionStore } from '../auth/node-session-store';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserStore } from '../auth/user-store';
import { DC_REROLL_MAX_PER_HOUR } from './dc-reroll-policy';
import { PathRtt } from './path-estimator';
import type { DcRerollCoordinator } from './peer-dc-reroll';
import type { RegisterPathInput } from './peer-live-registry';
import { PeerManager } from './peer-manager';
import type { LivePeer } from './peer-reconnect-wake';
import { dummyUplink } from './peer-test-fixtures';
import { decodeSdpSignal } from './rtc/ice';
import { seedNodeIdentity, seedUser, waitUntil } from './test-support';
import type { PeerTransportKind } from './types';

const HTTP_OPEN = new TextEncoder().encode(
  JSON.stringify({ type: 'http', method: 'GET', path: '/api/auth/challenge' })
);

function dummySessionStore(): NodeSessionStore {
  return {
    verify: () => ({ ok: true, session: { userId: 'user-1' } }),
  } as unknown as NodeSessionStore;
}

type Fixture = { close: () => void; stop?: () => Promise<void> };

/** 两台真实 PeerManager + 假 node-datachannel：重掷会在同一对节点间再建一条独立的 PC。 */
async function setupRerollPair(fixtures: Fixture[]) {
  const { db, close } = createMigratedAuthDb();
  fixtures.push({ close });
  const store = new UserStore(db);
  seedUser(store);
  const small = seedNodeIdentity(store, 'user-1', { nodeId: new Uint8Array(16).fill(0x01) });
  const large = seedNodeIdentity(store, 'user-1', { nodeId: new Uint8Array(16).fill(0xff) });
  for (const [id, name] of [
    [small.nodeId, 'small'],
    [large.nodeId, 'large'],
  ] as const) {
    store.upsertPeer({
      nodeId: id,
      name,
      endpointsJson: '[]',
      inventoryJson: '{}',
      directCapable: true,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
  }
  const { createFakeNativeModule } = await import('./rtc/test-fakes');
  const { RtcPeerManager } = await import('./rtc');
  const fake = createFakeNativeModule();
  const iceConfigProvider = () => ({ stun: [] as string[], turn: null });
  const rtcOf = (identity: typeof small) =>
    new RtcPeerManager({
      loadNative: async () => fake.module,
      iceConfigProvider,
      identity,
      userStore: store,
      handshakeTimeoutMs: 2_000,
    });
  const rtcSmall = rtcOf(small);
  const rtcLarge = rtcOf(large);
  fixtures.push({ close: () => rtcSmall.close() });
  fixtures.push({ close: () => rtcLarge.close() });
  await Promise.all([rtcSmall.ready(), rtcLarge.ready()]);

  const holderSmall: { manager: PeerManager | null } = { manager: null };
  const holderLarge: { manager: PeerManager | null } = { manager: null };
  const forward = (
    target: { manager: PeerManager | null },
    fromId: string,
    msg: {
      t: string;
      rtcSession?: string;
      from?: string;
      to?: string;
      sdp?: string;
      candidate?: string;
    }
  ) => {
    if (msg.t !== 'rtc.signal' || !target.manager) return;
    target.manager.receiveRtcSignal(fromId, {
      rtcSession: msg.rtcSession ?? '',
      from: msg.from === 'browser' ? 'browser' : 'node',
      to: msg.to ?? '',
      sdp: msg.sdp ?? null,
      candidate: msg.candidate ?? null,
    });
  };
  const uplinkSmall = dummyUplink(small, store);
  uplinkSmall.state = 'online';
  const holdOffers: Array<{
    t: string;
    rtcSession?: string;
    from?: string;
    to?: string;
    sdp?: string;
    candidate?: string;
  }> = [];
  const reorder = { offerAfterCandidate: false };
  uplinkSmall.sendCtl = (msg) => {
    const payload = msg as {
      t: string;
      rtcSession?: string;
      from?: string;
      to?: string;
      sdp?: string;
      candidate?: string;
    };
    if (
      reorder.offerAfterCandidate &&
      payload.t === 'rtc.signal' &&
      payload.sdp &&
      decodeSdpSignal(payload.sdp)?.type === 'offer'
    ) {
      holdOffers.push(payload);
      return;
    }
    forward(holderLarge, small.nodeId, payload);
    if (reorder.offerAfterCandidate && payload.t === 'rtc.signal' && payload.candidate) {
      const held = holdOffers.shift();
      if (held) forward(holderLarge, small.nodeId, held);
    }
  };
  const uplinkLarge = dummyUplink(large, store);
  uplinkLarge.state = 'online';
  uplinkLarge.sendCtl = (msg) => forward(holderSmall, large.nodeId, msg as never);

  const transportsLarge: Array<PeerTransportKind | null> = [];
  let httpStreams = 0;
  const managerSmall = new PeerManager({
    identity: small,
    userStore: store,
    uplink: uplinkSmall,
    peerPort: 0,
    startServer: false,
    rtc: rtcSmall,
  });
  const managerLarge = new PeerManager({
    identity: large,
    userStore: store,
    uplink: uplinkLarge,
    peerPort: 0,
    startServer: false,
    rtc: rtcLarge,
    sessionStore: dummySessionStore(),
    dispatchHttp: () => {
      httpStreams += 1;
      return new Promise(() => {});
    },
    onLinkInfo: (info) => transportsLarge.push(info.transport),
  });
  holderSmall.manager = managerSmall;
  holderLarge.manager = managerLarge;
  fixtures.push({ close, stop: () => managerSmall.stop() });
  fixtures.push({ close, stop: () => managerLarge.stop() });
  return {
    small,
    large,
    managerSmall,
    managerLarge,
    transportsLarge,
    httpStreamsOf: () => httpStreams,
    connections: fake.connections,
    reorder,
  };
}

function livePeerOf(manager: PeerManager, nodeId: string): LivePeer | undefined {
  return (manager as unknown as { state: { live: Map<string, LivePeer> } }).state.live.get(nodeId);
}

function rerollOf(manager: PeerManager): DcRerollCoordinator {
  return (manager as unknown as { reroll: DcRerollCoordinator }).reroll;
}

function meshInternals(manager: PeerManager) {
  return manager as unknown as {
    state: {
      live: Map<string, LivePeer>;
      retiring: Map<string, Set<LivePeer>>;
      bestScores: { note(peer: string, transport: string, score: number, now: number): void };
    };
    dialer: {
      hasWsRerollInflight: (nodeId: string) => boolean;
      hasDcInflight: (nodeId: string) => boolean;
    };
    registry: { registerPath: (input: RegisterPathInput) => LinkSession | null };
  };
}

/** 记下之后登记成路径的 session：重掷出来的新五元组只是同传输的另一条路径。 */
function recordRegistered(manager: PeerManager): RegisterPathInput[] {
  const registry = meshInternals(manager).registry;
  const orig = registry.registerPath.bind(registry);
  const rows: RegisterPathInput[] = [];
  registry.registerPath = (input) => {
    rows.push(input);
    return orig(input);
  };
  return rows;
}

/** live 路径评分正好是 ms，链路足够老，可以参与重掷判定。 */
function scoreLive(live: LivePeer, ms: number): void {
  live.rtt = new PathRtt();
  for (let i = 0; i < 3; i += 1) live.rtt.record(ms, Date.now());
  live.rttMs = ms;
  live.linkSinceAt = Date.now() - 90_000;
}

async function establishDc(
  pair: Awaited<ReturnType<typeof setupRerollPair>>
): Promise<LinkSession> {
  const link = await pair.managerLarge.getLink(pair.small.nodeId);
  await waitUntil(() => pair.managerSmall.transportOf(pair.large.nodeId) === 'dc', 5_000);
  await waitUntil(() => pair.managerLarge.transportOf(pair.small.nodeId) === 'dc', 5_000);
  // link.hello 双向走完后，两端都拿到 quiesce + reroll 能力。
  await waitUntil(() => pair.managerSmall.quiesceCapableOf(pair.large.nodeId), 5_000);
  await waitUntil(() => pair.managerLarge.quiesceCapableOf(pair.small.nodeId), 5_000);
  return link;
}

/** 给两端 live 定一个正式评分：没有评分时按首个样本重做初选，负载下新旧样本差几毫秒就会换 live。 */
function pinLive(
  pair: Pick<
    Awaited<ReturnType<typeof setupRerollPair>>,
    'small' | 'large' | 'managerSmall' | 'managerLarge'
  >
): void {
  scoreLive(livePeerOf(pair.managerSmall, pair.large.nodeId) as LivePeer, 1);
  scoreLive(livePeerOf(pair.managerLarge, pair.small.nodeId) as LivePeer, 1);
}

describe('DC 重掷（make-before-break）', () => {
  const fixtures: Fixture[] = [];
  afterEach(async () => {
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
  });

  test('重掷新建一条 DC 路径：两端登记、live 不断、在途流继续跑，应答侧不掉线', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    pinLive(pair);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const oldLarge = pair.managerLarge.getLive(pair.small.nodeId);
    expect(oldSmall).toBeTruthy();

    // 旧链路上先挂一条一直不结束的 HTTP 流。
    const inflight = await (oldSmall as LinkSession).openStream(HTTP_OPEN);
    await waitUntil(() => pair.httpStreamsOf() === 1, 2_000);
    let inflightClosed = false;
    void inflight.closed.then(() => {
      inflightClosed = true;
    });

    const pcsBefore = pair.connections.length;
    pair.transportsLarge.length = 0;
    const smallRows = recordRegistered(pair.managerSmall);
    const largeRows = recordRegistered(pair.managerLarge);
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
    await waitUntil(() => smallRows.some((row) => row.transport === 'dc'), 5_000);
    await waitUntil(() => largeRows.some((row) => row.transport === 'dc'), 5_000);

    // 新建了一对 PC（新端口对），两端仍是 dc。
    expect(pair.connections.length).toBeGreaterThan(pcsBefore);
    expect(pair.managerSmall.transportOf(pair.large.nodeId)).toBe('dc');
    expect(pair.managerLarge.transportOf(pair.small.nodeId)).toBe('dc');
    // 应答侧从头到尾没有报过离线：新 DC 只是另一条路径。
    expect(pair.transportsLarge).not.toContain(null);
    // 两条都没测出明显差距：lifecycle owner 去重留旧的，live 不动。
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBe(oldSmall);
    expect(pair.managerLarge.getLive(pair.small.nodeId)).toBe(oldLarge);

    // 旧 session 没被关掉，在途流照旧。
    expect(inflightClosed).toBe(false);
    const raced = await Promise.race([
      (oldSmall as LinkSession).closed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 50)),
    ]);
    expect(raced).toBe('open');
    expect(inflightClosed).toBe(false);
    expect(pair.httpStreamsOf()).toBe(1);
  }, 20_000);

  test('已有 DC 在途时重掷是空操作：只建一对新 PC', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    pinLive(pair);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const before = pair.connections.length;
    const rows = recordRegistered(pair.managerSmall);
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(false);
    await waitUntil(() => rows.some((row) => row.transport === 'dc'), 5_000);
    await waitUntil(() => pair.managerLarge.transportOf(pair.small.nodeId) === 'dc', 5_000);
    expect(pair.connections.length - before).toBe(2);
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBe(oldSmall);
  }, 20_000);

  test('每对端每小时最多 3 次', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    const dialer = meshInternals(pair.managerSmall).dialer;
    for (let i = 0; i < DC_REROLL_MAX_PER_HOUR; i += 1) {
      expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
      await waitUntil(() => !dialer.hasDcInflight(pair.large.nodeId), 5_000);
    }
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(false);
  }, 30_000);

  test('应答侧（字典序较大的一端）不会自己发起重掷', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    expect(pair.managerLarge.rerollDc(pair.small.nodeId)).toBe(false);
  }, 20_000);

  test('live DC 记下 ICE epoch；候选先于 offer 到达时重掷仍能建起新 DC', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    pinLive(pair);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const oldLarge = pair.managerLarge.getLive(pair.small.nodeId);
    const oldEpochSmall = livePeerOf(pair.managerSmall, pair.large.nodeId)?.rtcEpoch;
    const oldEpochLarge = livePeerOf(pair.managerLarge, pair.small.nodeId)?.rtcEpoch;
    expect(oldEpochSmall).toEqual(expect.any(Number));
    expect(oldEpochLarge).toBe(oldEpochSmall);

    pair.reorder.offerAfterCandidate = true;
    const largeRows = recordRegistered(pair.managerLarge);
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
    await waitUntil(() => largeRows.some((row) => row.transport === 'dc'), 5_000);
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBe(oldSmall);
    expect(pair.managerLarge.getLive(pair.small.nodeId)).toBe(oldLarge);
    const nextEpoch = largeRows.find((row) => row.transport === 'dc')?.meta?.rtcEpoch;
    expect(nextEpoch).toBeGreaterThan(oldEpochLarge as number);
  }, 20_000);

  test('满预算且超过 90s 仍应答；更高 epoch offer 不投给 live 监听', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    const seen: string[] = [];
    const listeners = (
      pair.managerLarge as unknown as {
        rtcListeners: Map<string, Set<(msg: { sdp?: string | null }) => void>>;
      }
    ).rtcListeners;
    let set = listeners.get(pair.small.nodeId);
    if (!set) {
      set = new Set();
      listeners.set(pair.small.nodeId, set);
    }
    set.add((msg) => {
      if (msg.sdp) seen.push(msg.sdp);
    });
    const rerolls = (
      pair.managerLarge as unknown as {
        state: { rerolls: Map<string, { count: number; lastAt: number | null }> };
      }
    ).state.rerolls;
    rerolls.set(pair.small.nodeId, {
      count: DC_REROLL_MAX_PER_HOUR,
      windowStartedAt: Date.now(),
      lastAt: Date.now() - 91_000,
      pendingPeerRequest: false,
    } as never);
    const largeRows = recordRegistered(pair.managerLarge);
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
    await waitUntil(() => largeRows.some((row) => row.transport === 'dc'), 5_000);
    expect(seen).toEqual([]);
    expect(pair.managerLarge.transportOf(pair.small.nodeId)).toBe('dc');
  }, 20_000);

  test('NAT 应答侧 DC 比自身最佳慢时请求 offerer 重掷：新 DC 作为另一条路径登记', async () => {
    const pair = await setupRerollPair(fixtures);
    await establishDc(pair);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const inflight = await (oldSmall as LinkSession).openStream(HTTP_OPEN);
    await waitUntil(() => pair.httpStreamsOf() === 1, 2_000);
    let inflightClosed = false;
    void inflight.closed.then(() => {
      inflightClosed = true;
    });
    const pcsBefore = pair.connections.length;
    const smallRows = recordRegistered(pair.managerSmall);
    meshInternals(pair.managerLarge).state.bestScores.note(pair.small.nodeId, 'dc', 90, Date.now());
    const live = livePeerOf(pair.managerLarge, pair.small.nodeId);
    expect(live).toBeTruthy();
    scoreLive(live as LivePeer, 190);
    rerollOf(pair.managerLarge).onPathScore(live as LivePeer);
    await waitUntil(() => smallRows.some((row) => row.transport === 'dc'), 5_000);
    expect(pair.connections.length).toBeGreaterThan(pcsBefore);
    expect(pair.managerSmall.transportOf(pair.large.nodeId)).toBe('dc');
    expect(pair.managerLarge.transportOf(pair.small.nodeId)).toBe('dc');
    expect(inflightClosed).toBe(false);
  }, 20_000);

  test('2.3.1 对端（无 reroll 能力）收不到 reroll-request', async () => {
    const pair = await setupRerollPair(fixtures);
    // 2.3.1 对端的每条 link.hello（含两端各自补发的那条）都不带 reroll 能力。
    rerollOf(pair.managerSmall).helloCaps = () => [];
    await establishDc(pair);
    const live = livePeerOf(pair.managerLarge, pair.small.nodeId);
    expect(live).toBeTruthy();
    expect(live!.rerollCapable).not.toBe(true);
    const sent: string[] = [];
    const orig = live!.session.ctl.send.bind(live!.session.ctl);
    live!.session.ctl.send = (bytes: Uint8Array) => {
      sent.push(new TextDecoder().decode(bytes));
      return orig(bytes);
    };
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const pcs = pair.connections.length;
    meshInternals(pair.managerLarge).state.bestScores.note(pair.small.nodeId, 'dc', 90, Date.now());
    scoreLive(live as LivePeer, 190);
    rerollOf(pair.managerLarge).onPathScore(live as LivePeer);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent.some((row) => row.includes('link.reroll-request'))).toBe(false);
    expect(pair.connections.length).toBe(pcs);
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBe(oldSmall);
  }, 20_000);
});

async function setupWsRerollPair(fixtures: Fixture[]) {
  const { db, close } = createMigratedAuthDb();
  fixtures.push({ close });
  const store = new UserStore(db);
  seedUser(store);
  const small = seedNodeIdentity(store, 'user-1', { nodeId: new Uint8Array(16).fill(0x01) });
  const large = seedNodeIdentity(store, 'user-1', { nodeId: new Uint8Array(16).fill(0xff) });
  let httpStreams = 0;
  const managerLarge = new PeerManager({
    identity: large,
    userStore: store,
    uplink: dummyUplink(large, store),
    peerPort: 0,
    hostname: '127.0.0.1',
    startServer: true,
    idleMs: 60_000,
    sessionStore: dummySessionStore(),
    dispatchHttp: () => {
      httpStreams += 1;
      return new Promise(() => {});
    },
  });
  fixtures.push({ close, stop: () => managerLarge.stop() });
  await managerLarge.start();
  const port = managerLarge.listenPort;
  expect(port).toBeGreaterThan(0);
  store.upsertPeer({
    nodeId: large.nodeId,
    name: 'large',
    endpointsJson: JSON.stringify([`ws://127.0.0.1:${port}/peer`]),
    inventoryJson: '{}',
    directCapable: false,
    lastSeenAt: Date.now(),
    listVersion: 1,
  });
  store.upsertPeer({
    nodeId: small.nodeId,
    name: 'small',
    endpointsJson: '[]',
    inventoryJson: '{}',
    directCapable: false,
    lastSeenAt: Date.now(),
    listVersion: 1,
  });
  const managerSmall = new PeerManager({
    identity: small,
    userStore: store,
    uplink: dummyUplink(small, store),
    peerPort: 0,
    startServer: false,
    idleMs: 60_000,
  });
  fixtures.push({ close, stop: () => managerSmall.stop() });
  return { small, large, managerSmall, managerLarge, httpStreamsOf: () => httpStreams };
}

describe('ws-secure 重赛（make-before-break）', () => {
  const fixtures: Fixture[] = [];
  afterEach(async () => {
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
  });

  test('重赛新建一条 ws-secure 路径：live 不断，在途流继续跑', async () => {
    const pair = await setupWsRerollPair(fixtures);
    const link = await pair.managerSmall.getLink(pair.large.nodeId);
    await waitUntil(() => pair.managerSmall.transportOf(pair.large.nodeId) === 'ws-secure', 5_000);
    await waitUntil(() => pair.managerLarge.transportOf(pair.small.nodeId) === 'ws-secure', 5_000);
    await waitUntil(() => pair.managerSmall.quiesceCapableOf(pair.large.nodeId), 5_000);
    await waitUntil(() => pair.managerLarge.quiesceCapableOf(pair.small.nodeId), 5_000);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const oldLarge = pair.managerLarge.getLive(pair.small.nodeId);
    expect(oldSmall).toBe(link);
    pinLive(pair);

    const inflight = await (oldSmall as LinkSession).openStream(HTTP_OPEN);
    await waitUntil(() => pair.httpStreamsOf() === 1, 2_000);
    let inflightClosed = false;
    void inflight.closed.then(() => {
      inflightClosed = true;
    });

    const smallRows = recordRegistered(pair.managerSmall);
    const largeRows = recordRegistered(pair.managerLarge);
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
    await waitUntil(() => smallRows.some((row) => row.transport === 'ws-secure'), 5_000);
    await waitUntil(() => largeRows.some((row) => row.transport === 'ws-secure'), 5_000);
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBe(oldSmall);
    expect(pair.managerLarge.getLive(pair.small.nodeId)).toBe(oldLarge);
    expect(pair.managerSmall.transportOf(pair.large.nodeId)).toBe('ws-secure');
    expect(pair.managerLarge.transportOf(pair.small.nodeId)).toBe('ws-secure');
    expect(inflightClosed).toBe(false);
    const raced = await Promise.race([
      (oldSmall as LinkSession).closed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 50)),
    ]);
    expect(raced).toBe('open');
    expect(pair.httpStreamsOf()).toBe(1);
  }, 20_000);

  test('应答侧不会自己发起 ws-secure 重赛', async () => {
    const pair = await setupWsRerollPair(fixtures);
    await pair.managerSmall.getLink(pair.large.nodeId);
    await waitUntil(() => pair.managerLarge.quiesceCapableOf(pair.small.nodeId), 5_000);
    expect(pair.managerLarge.rerollDc(pair.small.nodeId)).toBe(false);
  }, 20_000);

  test('foreground ws dial 与重赛竞速：共享一次拨号、live 仍是 ws-secure', async () => {
    const pair = await setupWsRerollPair(fixtures);
    await pair.managerSmall.getLink(pair.large.nodeId);
    await waitUntil(() => pair.managerSmall.quiesceCapableOf(pair.large.nodeId), 5_000);
    await waitUntil(() => pair.managerLarge.quiesceCapableOf(pair.small.nodeId), 5_000);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const oldLarge = pair.managerLarge.getLive(pair.small.nodeId);

    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(true);
    expect(meshInternals(pair.managerSmall).dialer.hasWsRerollInflight(pair.large.nodeId)).toBe(
      true
    );
    const probe = pair.managerSmall.forceProbe(pair.large.nodeId);
    const probed = await probe;
    expect(probed).toBeTruthy();
    expect(meshInternals(pair.managerSmall).dialer.hasWsRerollInflight(pair.large.nodeId)).toBe(
      false
    );
    await waitUntil(() => pair.managerLarge.transportOf(pair.small.nodeId) === 'ws-secure', 5_000);
    expect(pair.managerSmall.transportOf(pair.large.nodeId)).toBe('ws-secure');
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBe(oldSmall);
    expect(oldLarge).toBeTruthy();
  }, 20_000);

  test('已有 foreground ws 在途时 rerollDc 放弃', async () => {
    const pair = await setupWsRerollPair(fixtures);
    await pair.managerSmall.getLink(pair.large.nodeId);
    await waitUntil(() => pair.managerSmall.quiesceCapableOf(pair.large.nodeId), 5_000);
    const oldSmall = pair.managerSmall.getLive(pair.large.nodeId);
    const probe = pair.managerSmall.forceProbe(pair.large.nodeId);
    expect(meshInternals(pair.managerSmall).dialer.hasWsRerollInflight(pair.large.nodeId)).toBe(
      true
    );
    expect(pair.managerSmall.rerollDc(pair.large.nodeId)).toBe(false);
    const probed = await probe;
    expect(probed).toBeTruthy();
    expect(pair.managerSmall.getLive(pair.large.nodeId)).toBeTruthy();
    expect(oldSmall).toBeTruthy();
  }, 20_000);
});
