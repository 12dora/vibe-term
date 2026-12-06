import { afterEach, describe, expect, test } from 'bun:test';
import {
  type ByteTransport,
  LinkMux,
  type LinkSession,
  createInMemoryLinkPair,
} from '@vibeterm/shared/link';
import type { NodeSessionStore } from '../auth/node-session-store';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserStore } from '../auth/user-store';
import { encodeJsonBytes } from './ctl';
import { PATH_DIAL_BACKOFF_MS } from './path-policy';
import {
  PEER_RETIRE_MAX_MS,
  PEER_RETIRE_MIN_MS,
  PEER_RETIRE_QUIET_MS,
  PeerManager,
} from './peer-manager';
import {
  PEER_DC_IDLE_MS,
  PEER_IDLE_MS,
  PEER_RETIRE_STREAM_LEAK_MS,
  type PeerManagerState,
} from './peer-manager-state';
import { dummyUplink, echoQuiesceCaps } from './peer-test-fixtures';
import { ImmediateScheduler, seedNodeIdentity, seedUser, waitUntil } from './test-support';

const HTTP_OPEN = new TextEncoder().encode(
  JSON.stringify({ type: 'http', method: 'GET', path: '/api/auth/challenge' })
);

/** 入站 ping 会换回 pong，但不再证明 DC。未证明的中继要留到 PEER_RETIRE_MAX_MS。 */
async function proveDcByMuxPing(remote: {
  ctl: {
    send(bytes: Uint8Array): void;
    onMessage(cb: (bytes: Uint8Array) => void): void;
  };
}): Promise<void> {
  const proved = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dc mux ping was not answered')), 1_000);
    remote.ctl.onMessage((bytes) => {
      let msg: { t?: string };
      try {
        msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string };
      } catch {
        return;
      }
      if (msg.t !== 'pong') return;
      clearTimeout(timer);
      resolve();
    });
  });
  remote.ctl.send(encodeJsonBytes({ t: 'ping' }));
  await proved;
}

function dummySessionStore(): NodeSessionStore {
  return {
    verify: () => ({ ok: true, session: { userId: 'user-1' } }),
  } as unknown as NodeSessionStore;
}

class DelayedPipeEnd implements ByteTransport {
  peer: DelayedPipeEnd | null = null;
  hold = false;
  private readonly queue: Uint8Array[] = [];
  private readonly dataCbs: Array<(bytes: Uint8Array) => void> = [];
  private readonly closeCbs: Array<(reason?: string) => void> = [];
  closed = false;

  send(bytes: Uint8Array): void {
    if (this.closed) return;
    const peer = this.peer;
    if (!peer || peer.closed) return;
    const copy = bytes.slice();
    if (this.hold) {
      this.queue.push(copy);
      return;
    }
    for (const cb of peer.dataCbs) cb(copy);
  }

  flush(): void {
    const peer = this.peer;
    if (!peer || peer.closed) {
      this.queue.length = 0;
      return;
    }
    const pending = this.queue.splice(0);
    for (const bytes of pending) {
      for (const cb of peer.dataCbs) cb(bytes);
    }
  }

  onData(cb: (bytes: Uint8Array) => void): void {
    this.dataCbs.push(cb);
  }

  onClose(cb: (reason?: string) => void): void {
    this.closeCbs.push(cb);
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    const peer = this.peer;
    this.peer = null;
    if (peer && !peer.closed) {
      peer.closed = true;
      peer.peer = null;
      for (const cb of peer.closeCbs) cb(reason);
    }
    for (const cb of this.closeCbs) cb(reason);
  }
}

function createDelayedLinkPair(): {
  left: LinkSession;
  right: LinkSession;
  holdLeftToRight: (hold: boolean) => void;
  holdRightToLeft: (hold: boolean) => void;
  flushLeftToRight: () => void;
  flushRightToLeft: () => void;
} {
  const a = new DelayedPipeEnd();
  const b = new DelayedPipeEnd();
  a.peer = b;
  b.peer = a;
  return {
    left: new LinkMux(a, { role: 'initiator' }),
    right: new LinkMux(b, { role: 'acceptor' }),
    holdLeftToRight: (hold) => {
      a.hold = hold;
    },
    holdRightToLeft: (hold) => {
      b.hold = hold;
    },
    flushLeftToRight: () => a.flush(),
    flushRightToLeft: () => b.flush(),
  };
}

function collectStatusEndpoints(session: LinkSession): string[] {
  const seen: string[] = [];
  session.ctl.onMessage((bytes) => {
    try {
      const msg = JSON.parse(new TextDecoder().decode(bytes)) as {
        t?: string;
        endpoints?: unknown;
      };
      if (msg.t === 'node.status') seen.push(JSON.stringify(msg.endpoints ?? null));
    } catch {
      // ignore non-json ctl
    }
  });
  return seen;
}

/** ensurePaths 只为近 PEER_IDLE_MS 内有用户流的对端补路径。 */
function markActive(manager: PeerManager, peerId: string, now: number): void {
  const state = (manager as unknown as { state: PeerManagerState }).state;
  state.peerActivity.set(peerId, { linkedAt: now, streamAt: now });
}

/** 给当前 live 记够 3 个样本让它有评分：之后到达的路径进 standby，不按 A16 初选立即接管。 */
function measureLive(manager: PeerManager, peerId: string, ms = 40): void {
  const state = (manager as unknown as { state: PeerManagerState }).state;
  const live = state.live.get(peerId);
  if (!live) throw new Error('no live path');
  const now = state.scheduler.now();
  for (let i = 0; i < 3; i += 1) live.rtt.record(ms, now);
  live.rttMs = live.rtt.score(now);
}

/** 远端像真实对端一样回 pong：路径保持健康，选路不因无人应答而改选。 */
function answerPings(remote: LinkSession): void {
  remote.ctl.onMessage((bytes) => {
    const msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string; sentAt?: unknown };
    if (msg.t === 'ping') remote.ctl.send(encodeJsonBytes({ t: 'pong', sentAt: msg.sentAt }));
  });
}

/** 对端在这条路径上发 link.quiesce：本端把它标为退役，并把 live 改选到其它路径。 */
function quiesceFromRemote(remote: LinkSession): void {
  remote.ctl.send(encodeJsonBytes({ t: 'link.quiesce' }));
}

/** 后台补路径在途：ensurePaths 对同一 (对端, 传输) 单飞，失败落账后才进入退避。 */
function pathDialInflight(manager: PeerManager, peerId: string): boolean {
  const internals = manager as unknown as { maintainer: { hasInflight(peerId: string): boolean } };
  return internals.maintainer.hasInflight(peerId);
}

function failingUplink(
  identity: { nodeId: string; edSecretKey: Uint8Array },
  userStore: UserStore
) {
  return dummyUplink(identity, userStore, async () => {
    throw new Error('no-relay');
  });
}

describe('PeerManager upgrade review fixes', () => {
  const fixtures: Array<{ close: () => void; stop?: () => Promise<void> }> = [];
  afterEach(async () => {
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
  });

  test('single-sided upgrade accepts an in-flight OPEN on the retiring link', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const delayed = createDelayedLinkPair();
    let accepted = 0;
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      sessionStore: dummySessionStore(),
      dispatchHttp: () => new Promise(() => {}),
    });
    const managerB = new PeerManager({
      identity: peer,
      userStore: store,
      uplink: dummyUplink(peer, store),
      peerPort: 0,
      startServer: false,
      sessionStore: dummySessionStore(),
      dispatchHttp: async () => {
        accepted += 1;
        return new Promise(() => {});
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    fixtures.push({ close, stop: () => managerB.stop() });
    expect(managerA.adoptLink(peer.nodeId, delayed.left, 'relay', self.nodeId)).toBe(delayed.left);
    expect(managerB.adoptLink(self.nodeId, delayed.right, 'relay', self.nodeId)).toBe(
      delayed.right
    );
    await waitUntil(
      () => managerA.quiesceCapableOf(peer.nodeId) && managerB.quiesceCapableOf(self.nodeId),
      2_000
    );
    measureLive(managerA, peer.nodeId);
    measureLive(managerB, self.nodeId);
    delayed.holdLeftToRight(true);

    const inflight = await delayed.left.openStream(HTTP_OPEN);
    const inflightClosed = inflight.closed.then((info) => info);

    const [wsA, wsB] = createInMemoryLinkPair();
    expect(managerB.adoptLink(self.nodeId, wsB, 'ws-secure', self.nodeId)).toBe(wsB);
    expect(managerA.adoptLink(peer.nodeId, wsA, 'ws-secure', self.nodeId)).toBe(wsA);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');
    quiesceFromRemote(delayed.right);
    await waitUntil(() => managerA.transportOf(peer.nodeId) === 'ws-secure', 2_000);

    delayed.flushLeftToRight();
    await waitUntil(() => accepted === 1, 2_000);
    await waitUntil(() => managerB.transportOf(self.nodeId) === 'ws-secure', 2_000);
    const raced = await Promise.race([
      inflightClosed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 50)),
    ]);
    expect(raced).toBeNull();
    expect(accepted).toBe(1);
  });

  test('alternating endpoints within cooldown coalesce into at most two upgrade dials', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    let dials = 0;
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: '[]',
      inventoryJson: '{}',
      directCapable: false,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      connectTimeoutMs: 20,
      wsFactory: () => {
        throw new Error('no-ws');
      },
      linkFactory: async () => {
        dials += 1;
        throw new Error('dial-failed');
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    await waitUntil(() => managerA.quiesceCapableOf(peer.nodeId), 2_000);
    for (let i = 0; i < 20; i++) {
      store.upsertPeer({
        nodeId: peer.nodeId,
        name: 'peer',
        endpointsJson: JSON.stringify([
          i % 2 === 0 ? 'ws://10.0.0.1:39001/peer' : 'ws://10.0.0.2:39001/peer',
        ]),
        inventoryJson: '{}',
        directCapable: false,
        lastSeenAt: Date.now(),
        listVersion: i + 1,
      });
      markActive(managerA, peer.nodeId, scheduler.now());
      managerA.notifyPeerEndpointsChanged(peer.nodeId);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(dials).toBeLessThanOrEqual(2);
    expect(dials).toBe(1);
  });

  test('failed background upgrades exponential-backoff before the next dial', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    let dials = 0;
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: '[]',
      inventoryJson: '{}',
      directCapable: false,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      connectTimeoutMs: 20,
      wsFactory: () => {
        throw new Error('no-ws');
      },
      linkFactory: async () => {
        dials += 1;
        throw new Error('dial-failed');
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    await waitUntil(() => managerA.quiesceCapableOf(peer.nodeId), 2_000);
    const backoffCapMs = 5 * 60 * 1000;
    const notify = () => {
      markActive(managerA, peer.nodeId, scheduler.now());
      managerA.notifyPeerEndpointsChanged(peer.nodeId);
    };
    for (let i = 1; i <= 8; i++) {
      notify();
      await waitUntil(() => dials === i, 2_000);
      await waitUntil(() => !pathDialInflight(managerA, peer.nodeId), 2_000);
      if (i < 8) scheduler.nowMs += backoffCapMs;
    }
    notify();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dials).toBe(8);
    scheduler.nowMs += PATH_DIAL_BACKOFF_MS;
    notify();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dials).toBe(8);
    scheduler.nowMs += backoffCapMs;
    notify();
    await waitUntil(() => dials === 9, 2_000);
  });

  test('periodic upgrade scan respects the global dial semaphore', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peers = Array.from({ length: 10 }, () => seedNodeIdentity(store, 'user-1'));
    const scheduler = new ImmediateScheduler();
    let current = 0;
    let max = 0;
    const unblock: Array<() => void> = [];
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      linkFactory: async () => {
        current += 1;
        max = Math.max(max, current);
        await new Promise<void>((resolve) => {
          unblock.push(() => {
            current -= 1;
            resolve();
          });
        });
        throw new Error('dial-failed');
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    for (const peer of peers) {
      const [relayA, relayB] = createInMemoryLinkPair();
      echoQuiesceCaps(relayB);
      expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
      fixtures.push({ close: () => relayB.close('test') });
    }
    await waitUntil(() => peers.every((peer) => managerA.quiesceCapableOf(peer.nodeId)), 2_000);
    for (const peer of peers) markActive(managerA, peer.nodeId, scheduler.now());
    await managerA.start();
    scheduler.tickIntervals();
    await waitUntil(() => max >= 1, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(max).toBeLessThanOrEqual(4);
    expect(current).toBeLessThanOrEqual(4);
    for (const release of [...unblock]) release();
  });

  test('caps accepted peer endpoints by count and length', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const tried: string[] = [];
    const long = `ws://127.0.0.1:1/${'x'.repeat(300)}`;
    const endpoints = [
      long,
      ...Array.from({ length: 20 }, (_, i) => `ws://127.0.0.1:${10_000 + i}/peer`),
    ];
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: JSON.stringify(endpoints),
      inventoryJson: '{}',
      directCapable: false,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      connectTimeoutMs: 20,
      wsFactory: (url) => {
        tried.push(url);
        throw new Error('no-connect');
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    await waitUntil(() => managerA.quiesceCapableOf(peer.nodeId), 2_000);
    markActive(managerA, peer.nodeId, Date.now());
    managerA.notifyPeerEndpointsChanged(peer.nodeId);
    await waitUntil(() => tried.length >= 16, 6_000);
    expect(tried).not.toContain(long);
    expect(tried.length).toBeLessThanOrEqual(16);
    expect(tried.length).toBe(16);
  });

  test('refresh advertises new status to a live peer whose link was not rebuilt', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const nodeA = seedNodeIdentity(store, 'user-1');
    const nodeB = seedNodeIdentity(store, 'user-1');
    const nodeC = seedNodeIdentity(store, 'user-1');
    let endpoints: unknown = ['ws://10.0.0.1:1/peer'];
    const scheduler = new ImmediateScheduler();
    const managerA = new PeerManager({
      identity: nodeA,
      userStore: store,
      uplink: dummyUplink(nodeA, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      statusProvider: () => ({
        version: '1',
        tmux: false,
        direct_capable: false,
        inventory: {},
        endpoints,
        name: 'A',
      }),
    });
    const managerB = new PeerManager({
      identity: nodeB,
      userStore: store,
      uplink: dummyUplink(nodeB, store),
      peerPort: 0,
      startServer: false,
    });
    const managerC = new PeerManager({
      identity: nodeC,
      userStore: store,
      uplink: dummyUplink(nodeC, store),
      peerPort: 0,
      startServer: false,
    });
    // 库只在最先压入的 { close } 里关：三个管理器都停完再关，免得后停的管理器拆链时查已关的库。
    const noop = () => {};
    fixtures.push({ close: noop, stop: () => managerA.stop() });
    fixtures.push({ close: noop, stop: () => managerB.stop() });
    fixtures.push({ close: noop, stop: () => managerC.stop() });

    const ab = createInMemoryLinkPair();
    const ac = createInMemoryLinkPair();
    const seenB = collectStatusEndpoints(ab[1]);
    const seenC = collectStatusEndpoints(ac[1]);
    expect(managerA.adoptLink(nodeB.nodeId, ab[0], 'ws-secure', nodeA.nodeId)).toBe(ab[0]);
    expect(managerB.adoptLink(nodeA.nodeId, ab[1], 'ws-secure', nodeA.nodeId)).toBe(ab[1]);
    expect(managerA.adoptLink(nodeC.nodeId, ac[0], 'ws-secure', nodeA.nodeId)).toBe(ac[0]);
    expect(managerC.adoptLink(nodeA.nodeId, ac[1], 'ws-secure', nodeA.nodeId)).toBe(ac[1]);
    await waitUntil(() => seenB.length === 1 && seenC.length === 1, 2_000);
    expect(seenB).toEqual(['["ws://10.0.0.1:1/peer"]']);
    expect(seenC).toEqual(['["ws://10.0.0.1:1/peer"]']);

    endpoints = ['ws://10.0.0.9:9/peer'];
    ab[0].close('rebuild');
    await waitUntil(() => managerA.transportOf(nodeB.nodeId) == null, 2_000);
    await waitUntil(() => managerB.transportOf(nodeA.nodeId) == null, 2_000);
    const ab2 = createInMemoryLinkPair();
    const seenB2 = collectStatusEndpoints(ab2[1]);
    expect(managerA.adoptLink(nodeB.nodeId, ab2[0], 'ws-secure', nodeA.nodeId)).toBe(ab2[0]);
    expect(managerB.adoptLink(nodeA.nodeId, ab2[1], 'ws-secure', nodeA.nodeId)).toBe(ab2[1]);
    await waitUntil(() => seenB2.length === 1, 2_000);
    expect(seenB2).toEqual(['["ws://10.0.0.9:9/peer"]']);
    expect(seenC).toEqual(['["ws://10.0.0.1:1/peer"]']);

    await managerA.start();
    scheduler.tickIntervals();
    await waitUntil(() => seenC.length === 2, 2_000);
    expect(seenC).toEqual(['["ws://10.0.0.1:1/peer"]', '["ws://10.0.0.9:9/peer"]']);
  });

  test('background upgrade is skipped when the peer does not ACK quiesce capability', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    let dials = 0;
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      linkFactory: async () => {
        dials += 1;
        throw new Error('should-not-dial');
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    fixtures.push({ close: () => relayB.close('test') });
    expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    managerA.notifyPeerEndpointsChanged(peer.nodeId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dials).toBe(0);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');
    expect(managerA.quiesceCapableOf(peer.nodeId)).toBe(false);
  });

  test('getLink does not replace an existing mixed-version link until quiesce is ACKed', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    let dials = 0;
    const [nextA, nextB] = createInMemoryLinkPair();
    fixtures.push({ close: () => nextB.close('test') });
    const managerIdle = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      linkFactory: async () => {
        dials += 1;
        return nextA;
      },
    });
    fixtures.push({ close, stop: () => managerIdle.stop() });
    const idlePair = createInMemoryLinkPair();
    expect(managerIdle.adoptLink(peer.nodeId, idlePair[0], 'relay', self.nodeId)).toBe(idlePair[0]);
    const kept = await managerIdle.getLink(peer.nodeId);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(kept).toBe(idlePair[0]);
    expect(dials).toBe(0);
    expect(managerIdle.transportOf(peer.nodeId)).toBe('relay');
    expect(managerIdle.quiesceCapableOf(peer.nodeId)).toBe(false);
  });

  test('getLink may still dial a new link when none exists without a quiesce ACK', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    let dials = 0;
    const [nextA, nextB] = createInMemoryLinkPair();
    fixtures.push({ close: () => nextB.close('test') });
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      linkFactory: async () => {
        dials += 1;
        return nextA;
      },
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const link = await manager.getLink(peer.nodeId);
    expect(dials).toBe(1);
    expect(link).toBe(nextA);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    expect(manager.quiesceCapableOf(peer.nodeId)).toBe(false);
  });

  test('retiring link with an active 60s stream is not hard-closed at the 30s cap', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    let accepted = 0;
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: () => new Promise(() => {}),
    });
    const managerB = new PeerManager({
      identity: peer,
      userStore: store,
      uplink: dummyUplink(peer, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: async () => {
        accepted += 1;
        return new Promise(() => {});
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    fixtures.push({ close, stop: () => managerB.stop() });
    const oldPair = createInMemoryLinkPair();
    expect(managerA.adoptLink(peer.nodeId, oldPair[0], 'relay', self.nodeId)).toBe(oldPair[0]);
    expect(managerB.adoptLink(self.nodeId, oldPair[1], 'relay', self.nodeId)).toBe(oldPair[1]);
    const inflight = await oldPair[0].openStream(HTTP_OPEN);
    const inflightClosed = inflight.closed.then((info) => info);
    await waitUntil(() => accepted === 1, 2_000);

    const [wsA, wsB] = createInMemoryLinkPair();
    expect(managerB.adoptLink(self.nodeId, wsB, 'ws-secure', self.nodeId)).toBe(wsB);
    expect(managerA.adoptLink(peer.nodeId, wsA, 'ws-secure', self.nodeId)).toBe(wsA);
    quiesceFromRemote(oldPair[1]);
    await waitUntil(() => managerA.transportOf(peer.nodeId) === 'ws-secure', 2_000);

    scheduler.nowMs += PEER_RETIRE_MAX_MS + 30_000;
    scheduler.tickIntervals();
    const raced = await Promise.race([
      inflightClosed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 50)),
    ]);
    expect(raced).toBeNull();
    expect(accepted).toBe(1);
  });

  test('retiring link re-quiesces after its last stream drains', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const [oldLocal, oldRemote] = createInMemoryLinkPair();
    const encodeCtl = (value: Record<string, unknown>) =>
      new TextEncoder().encode(JSON.stringify(value));
    let quiesces = 0;
    oldRemote.ctl.onMessage((bytes) => {
      const msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string };
      if (msg.t === 'link.hello') {
        oldRemote.ctl.send(encodeCtl({ t: 'link.hello', caps: ['quiesce'] }));
      } else if (msg.t === 'link.quiesce') {
        quiesces += 1;
        if (quiesces === 1) {
          oldRemote.ctl.send(encodeCtl({ t: 'link.quiesce.ack' }));
          oldRemote.ctl.send(encodeCtl({ t: 'link.quiesce' }));
        }
      }
    });
    expect(manager.adoptLink(peer.nodeId, oldLocal, 'relay', self.nodeId)).toBe(oldLocal);
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId), 2_000);
    const incoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      oldRemote.onStream(resolve)
    );
    const outbound = await oldLocal.openStream(HTTP_OPEN);
    const inbound = await incoming;

    const [nextLocal, nextRemote] = createInMemoryLinkPair();
    fixtures.push({ close: () => nextRemote.close('test') });
    expect(manager.adoptLink(peer.nodeId, nextLocal, 'ws-secure', self.nodeId)).toBe(nextLocal);
    quiesceFromRemote(oldRemote);
    await waitUntil(() => quiesces === 1, 2_000);

    await Promise.all([outbound.end(), inbound.end()]);
    await Promise.all([outbound.closed, inbound.closed]);
    await waitUntil(() => quiesces === 2, 2_000);
    const beforeAck = await Promise.race([
      oldRemote.closed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 30)),
    ]);
    expect(beforeAck).toBe('open');

    oldRemote.ctl.send(encodeCtl({ t: 'link.quiesce.ack' }));
    oldRemote.ctl.send(encodeCtl({ t: 'link.quiesce' }));
    expect((await oldRemote.closed).reason).toBe('replaced');
  });

  test('legacy peer inbound upgrade with an OPEN in flight does not replace the live link', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    const delayed = createDelayedLinkPair();
    delayed.holdLeftToRight(true);
    let accepted = 0;
    delayed.right.onStream(() => {
      accepted += 1;
    });
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: () => new Promise(() => {}),
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    expect(managerA.adoptLink(peer.nodeId, delayed.left, 'relay', self.nodeId)).toBe(delayed.left);
    expect(managerA.quiesceCapableOf(peer.nodeId)).toBe(false);

    const inflight = await delayed.left.openStream(HTTP_OPEN);
    const inflightClosed = inflight.closed.then((info) => info);

    const [wsA, wsB] = createInMemoryLinkPair();
    fixtures.push({ close: () => wsB.close('test') });
    const kept = managerA.adoptLink(peer.nodeId, wsA, 'ws-secure', peer.nodeId);
    expect(kept).toBe(wsA);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');
    expect(managerA.quiesceCapableOf(peer.nodeId)).toBe(false);

    scheduler.nowMs += PEER_RETIRE_MIN_MS + PEER_RETIRE_QUIET_MS + PEER_RETIRE_MAX_MS;
    scheduler.tickIntervals();
    delayed.flushLeftToRight();
    await waitUntil(() => accepted === 1, 2_000);
    const raced = await Promise.race([
      inflightClosed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 50)),
    ]);
    expect(raced).toBeNull();
    expect(accepted).toBe(1);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');
  });

  test('revoking a node drops parked inbound instead of promoting it', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [liveA, liveB] = createInMemoryLinkPair();
    fixtures.push({ close: () => liveB.close('test') });
    expect(managerA.adoptLink(peer.nodeId, liveA, 'relay', self.nodeId)).toBe(liveA);

    const [parkA, parkB] = createInMemoryLinkPair();
    const parkedClosed = parkB.closed;
    expect(managerA.adoptLink(peer.nodeId, parkA, 'ws-secure', peer.nodeId)).toBe(parkA);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');

    store.markCertRevoked(peer.nodeId, 9);
    managerA.onRevoked(peer.nodeId);
    expect(managerA.getLive(peer.nodeId)).toBeNull();
    expect(managerA.transportOf(peer.nodeId)).toBeNull();
    expect((await parkedClosed).reason).toBe('revoked');
  });

  test('track refuses to promote a parked link after the cert is revoked', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [liveA, liveB] = createInMemoryLinkPair();
    fixtures.push({ close: () => liveB.close('test') });
    expect(managerA.adoptLink(peer.nodeId, liveA, 'relay', self.nodeId)).toBe(liveA);

    const [parkA, parkB] = createInMemoryLinkPair();
    expect(managerA.adoptLink(peer.nodeId, parkA, 'ws-secure', peer.nodeId)).toBe(parkA);
    store.markCertRevoked(peer.nodeId, 9);
    liveA.close('drop-live');
    await liveB.closed;
    await waitUntil(() => managerA.getLive(peer.nodeId) == null, 2_000);
    expect(managerA.transportOf(peer.nodeId)).toBeNull();
    expect((await parkB.closed).reason).toMatch(/revoked|not-trusted|not admitted/);
  });

  test('openStream on the session getLink returned still works after a later upgrade swap', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    await waitUntil(() => managerA.quiesceCapableOf(peer.nodeId));
    const incomingP = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      relayB.onStream(resolve)
    );
    const held = await managerA.getLink(peer.nodeId);
    expect(held).toBe(relayA);
    const [wsA, wsB] = createInMemoryLinkPair();
    fixtures.push({ close: () => wsB.close('test') });
    echoQuiesceCaps(wsB);
    expect(managerA.adoptLink(peer.nodeId, wsA, 'ws-secure', self.nodeId)).toBe(wsA);
    quiesceFromRemote(relayB);
    await waitUntil(() => managerA.transportOf(peer.nodeId) === 'ws-secure', 2_000);
    const outbound = await held.openStream(HTTP_OPEN);
    const inbound = await incomingP;
    await outbound.write(new TextEncoder().encode('held-link'));
    await outbound.end();
    const reader = inbound.readable.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value?.bytes)).toBe('held-link');
    inbound.end();
  });

  test('DC track of a live relay with an http stream does not reset the old session within 5s', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    let accepted = 0;
    const managerA = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: () => new Promise(() => {}),
    });
    const managerB = new PeerManager({
      identity: peer,
      userStore: store,
      uplink: dummyUplink(peer, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: async () => {
        accepted += 1;
        return new Promise(() => {});
      },
    });
    fixtures.push({ close, stop: () => managerA.stop() });
    fixtures.push({ close, stop: () => managerB.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    echoQuiesceCaps(relayA);
    expect(managerA.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    expect(managerB.adoptLink(self.nodeId, relayB, 'relay', self.nodeId)).toBe(relayB);
    await waitUntil(
      () => managerA.quiesceCapableOf(peer.nodeId) && managerB.quiesceCapableOf(self.nodeId)
    );
    const inflight = await relayA.openStream(HTTP_OPEN);
    await waitUntil(() => accepted === 1);
    const retired = relayA.closed;
    let retiredDone = false;
    void retired.then(() => {
      retiredDone = true;
    });

    measureLive(managerA, peer.nodeId);
    const [dcA, dcB] = createInMemoryLinkPair();
    echoQuiesceCaps(dcB);
    expect(managerA.adoptLink(peer.nodeId, dcA, 'dc', self.nodeId)).toBe(dcA);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');
    await proveDcByMuxPing(dcB);

    scheduler.advance(5_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(retiredDone).toBe(false);
    expect(accepted).toBe(1);

    inflight.reset('done');
    await inflight.closed;
    scheduler.advance(PEER_RETIRE_MAX_MS);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(retiredDone).toBe(false);
    expect(managerA.transportOf(peer.nodeId)).toBe('relay');
  });

  test('idle-close of a DC does not close a retiring relay session that still has a stream', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: () => new Promise(() => {}),
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    answerPings(relayB);
    expect(manager.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const stream = await relayA.openStream(HTTP_OPEN);
    const relayClosed = relayA.closed.then((info) => info.reason);

    const [dcA, dcB] = createInMemoryLinkPair();
    echoQuiesceCaps(dcB);
    answerPings(dcB);
    const dcClosed = dcA.closed.then((info) => info.reason);
    expect(manager.adoptLink(peer.nodeId, dcA, 'dc', self.nodeId)).toBe(dcA);
    // relay 已有临时样本：没样本的 DC 不抢占，等它首个 pong 后同档按 rank 接管 live（A16）；
    // relay 上的 HTTP 流不可续传，留在 relay 上（A15）。
    await waitUntil(() => manager.transportOf(peer.nodeId) === 'dc');

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    await flush();
    scheduler.nowMs += PEER_IDLE_MS;
    scheduler.tickIntervals();
    await flush();
    scheduler.nowMs += PEER_DC_IDLE_MS - PEER_IDLE_MS;
    scheduler.tickIntervals();
    await flush();
    expect(manager.transportOf(peer.nodeId)).toBe('dc');
    const dcRaced = await Promise.race([
      dcClosed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 30)),
    ]);
    expect(dcRaced).toBe('open');
    const raced = await Promise.race([
      relayClosed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 30)),
    ]);
    expect(raced).toBe('open');
    expect(stream.closed).toBeInstanceOf(Promise);
    await stream.end();
  });

  test('replaced session with streams survives PEER_RETIRE_MAX_MS; new outbound uses live; inbound on retiring is kept', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const scheduler = new ImmediateScheduler();
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: failingUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      sessionStore: dummySessionStore(),
      dispatchHttp: () => new Promise(() => {}),
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const [relayA, relayB] = createInMemoryLinkPair();
    echoQuiesceCaps(relayB);
    expect(manager.adoptLink(peer.nodeId, relayA, 'relay', self.nodeId)).toBe(relayA);
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const inflight = await relayA.openStream(HTTP_OPEN);
    const relayClosed = relayA.closed.then((info) => info.reason);

    const [dcA, dcB] = createInMemoryLinkPair();
    echoQuiesceCaps(dcB);
    expect(manager.adoptLink(peer.nodeId, dcA, 'dc', self.nodeId)).toBe(dcA);
    quiesceFromRemote(relayB);
    await waitUntil(() => manager.transportOf(peer.nodeId) === 'dc', 2_000);
    expect(await manager.getLink(peer.nodeId)).toBe(dcA);

    const dcIncoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      dcB.onStream(resolve)
    );
    const liveSession = await manager.getLink(peer.nodeId);
    expect(liveSession).toBe(dcA);
    const outbound = await liveSession.openStream(HTTP_OPEN);
    const dcStream = await dcIncoming;
    const token = new TextEncoder().encode('live-outbound');
    await outbound.write(token);
    const chunk = await dcStream.readable.getReader().read();
    expect(new TextDecoder().decode(chunk.value?.bytes)).toBe('live-outbound');
    outbound.end();
    dcStream.end();

    const inbound = await relayB.openStream(HTTP_OPEN);
    const inboundClosed = inbound.closed.then((info) => info.reason);
    const inboundStillOpen = await Promise.race([
      inboundClosed,
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 30)),
    ]);
    expect(inboundStillOpen).toBe('open');

    scheduler.advance(PEER_RETIRE_MAX_MS);
    const stillOpen = await Promise.race([
      relayClosed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 20)),
    ]);
    expect(stillOpen).toBe('open');
    expect(inflight.closed).toBeInstanceOf(Promise);

    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(String(args[0] ?? ''));
    };
    try {
      scheduler.advance(PEER_RETIRE_STREAM_LEAK_MS - PEER_RETIRE_MAX_MS + 1);
      expect(await relayClosed).toBe('retired');
    } finally {
      console.warn = origWarn;
    }
    expect(warns.some((line) => line.includes('retire leak-guard'))).toBe(true);
    await inbound.end();
  });
});
