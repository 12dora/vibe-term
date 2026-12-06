import { afterEach, describe, expect, test } from 'bun:test';
import { type LinkSession, createInMemoryLinkPair } from '@vibeterm/shared/link';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserStore } from '../auth/user-store';
import { encodeJsonBytes } from './ctl';
import { PeerManager } from './peer-manager';
import { PEER_PING_INTERVAL_MS } from './peer-manager-state';
import { dummyUplink } from './peer-test-fixtures';
import { ImmediateScheduler, seedNodeIdentity, seedUser } from './test-support';

const HTTP_OPEN = encodeJsonBytes({
  type: 'http',
  method: 'GET',
  path: '/api/auth/challenge',
});

type LiveRow = {
  session: LinkSession;
  transport: string;
  rttMs: number | null;
  quiesceCapable: boolean;
  retiring: boolean;
  liveSinceAt: number;
  rtt: { record(ms: number, now: number): void };
};

type Host = {
  state: { live: Map<string, LiveRow>; standby: Map<string, Set<LiveRow>> };
  selector: { evaluate(peerId: string): void };
  drain: { retirePeer(path: LiveRow, reason: string): void };
};

function answerPings(remote: LinkSession): void {
  remote.ctl.onMessage((bytes) => {
    let msg: { t?: string; sentAt?: number };
    try {
      msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string; sentAt?: number };
    } catch {
      return;
    }
    if (msg.t !== 'ping') return;
    remote.ctl.send(encodeJsonBytes({ t: 'pong', sentAt: msg.sentAt }));
  });
}

describe('link lifecycle: one owner per session', () => {
  const fixtures: Array<{ close: () => void; stop?: () => Promise<void> }> = [];
  afterEach(async () => {
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
  });

  function setup() {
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
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
    });
    fixtures.push({ close, stop: () => manager.stop() });
    return { manager, self, peer, scheduler, host: manager as unknown as Host };
  }

  test('hello queued before adopt still marks quiesceCapable', async () => {
    const { manager, self, peer, host } = setup();
    const [local, remote] = createInMemoryLinkPair();
    remote.ctl.send(encodeJsonBytes({ t: 'link.hello', caps: ['quiesce'] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.adoptLink(peer.nodeId, local, 'relay', self.nodeId);
    expect(host.state.live.get(peer.nodeId)?.quiesceCapable).toBe(true);
  });

  test('promote relay to DC keeps the in-flight relay stream', async () => {
    const { manager, self, peer, scheduler, host } = setup();
    const [relayL, relayR] = createInMemoryLinkPair();
    relayR.onStream(() => {});
    manager.adoptLink(peer.nodeId, relayL, 'relay', self.nodeId);
    const relayLive = host.state.live.get(peer.nodeId);
    expect(relayLive).toBeDefined();
    if (!relayLive) return;
    const inflight = await relayL.openStream(HTTP_OPEN);
    let closedInfo: { reason?: string } | null = null;
    void relayL.closed.then((info) => {
      closedInfo = info;
    });
    let streamInfo: { reason?: string } | null = null;
    void inflight.closed.then((info) => {
      streamInfo = info;
    });
    const [dcL] = createInMemoryLinkPair();
    manager.adoptLink(peer.nodeId, dcL, 'dc', self.nodeId);
    expect(host.state.live.get(peer.nodeId)?.session).toBe(relayL);
    const dc = [...(host.state.standby.get(peer.nodeId) ?? [])][0];
    expect(dc?.session).toBe(dcL);
    if (!dc) return;
    for (let i = 0; i < 3; i += 1) {
      relayLive.rtt.record(186, scheduler.nowMs);
      dc.rtt.record(40, scheduler.nowMs);
    }
    relayLive.liveSinceAt = scheduler.nowMs - 31_000;
    for (let i = 0; i < 3; i += 1) {
      host.selector.evaluate(peer.nodeId);
      scheduler.nowMs += 7_500;
    }
    await Promise.resolve();
    expect(host.state.live.get(peer.nodeId)?.session).toBe(dcL);
    expect([...(host.state.standby.get(peer.nodeId) ?? [])].map((row) => row.session)).toEqual([
      relayL,
    ]);
    expect(closedInfo).toBeNull();
    expect(streamInfo).toBeNull();
  });

  test('a retiring DC closes on missed pong instead of lingering', async () => {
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
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const host = manager as unknown as Host;
    const [oldL, oldR] = createInMemoryLinkPair();
    oldR.onStream(() => {});
    manager.adoptLink(peer.nodeId, oldL, 'dc', self.nodeId);
    await oldL.openStream(HTTP_OPEN);
    const [nextL, nextR] = createInMemoryLinkPair();
    answerPings(nextR);
    manager.adoptLink(peer.nodeId, nextL, 'ws-secure', self.nodeId);
    const oldRow = host.state.live.get(peer.nodeId);
    if (!oldRow) throw new Error('missing live');
    host.drain.retirePeer(oldRow, 'replaced');
    expect(oldRow.retiring).toBe(true);
    expect(host.state.live.get(peer.nodeId)?.session).toBe(nextL);
    const pipe = oldL as unknown as { transport: { peer: { peer: unknown } | null } };
    const other = pipe.transport.peer;
    pipe.transport.peer = null;
    if (other) other.peer = null;
    for (let i = 0; i < 8; i += 1) {
      scheduler.advance(PEER_PING_INTERVAL_MS);
      for (let step = 0; step < 4; step += 1) await Promise.resolve();
    }
    expect((await oldL.closed).reason).toBe('missed-pong');
  });

  test('retiring DC pong only clears missed pongs', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const infos: Array<{ transport: string | null; rttMs: number | null }> = [];
    const scheduler = new ImmediateScheduler();
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      onLinkInfo: (info) => {
        infos.push({ transport: info.transport, rttMs: info.rttMs });
      },
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const internal = manager as unknown as {
      state: {
        live: Map<
          string,
          { transport: string; retiring: boolean; rttMs: number | null; missedPongs: number }
        >;
        generation: number;
      };
      drain: { retirePeer: (path: unknown, reason: string) => void };
    };
    const [dcL, dcR] = createInMemoryLinkPair();
    dcR.ctl.onMessage((bytes) => {
      const msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string; sentAt?: number };
      if (msg.t !== 'ping') return;
      setTimeout(() => dcR.ctl.send(encodeJsonBytes({ t: 'pong', sentAt: msg.sentAt })), 40);
    });
    dcR.onStream(() => {});
    manager.adoptLink(peer.nodeId, dcL, 'dc', self.nodeId);
    const dcLive = internal.state.live.get(peer.nodeId);
    await dcL.openStream(HTTP_OPEN);
    const [relayL] = createInMemoryLinkPair();
    manager.adoptLink(peer.nodeId, relayL, 'relay', self.nodeId);
    internal.drain.retirePeer(dcLive, 'replaced');
    expect(internal.state.live.get(peer.nodeId)?.transport).toBe('relay');
    expect(dcLive?.retiring).toBe(true);
    infos.length = 0;
    scheduler.advance(15_000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(infos.every((info) => info.transport === 'relay')).toBe(true);
    expect(dcLive?.rttMs).toBeNull();
    expect(dcLive?.missedPongs).toBe(0);
    expect(internal.state.live.get(peer.nodeId)?.transport).toBe('relay');
  });

  test('inbound OPEN of an unknown type is reset', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler: new ImmediateScheduler(),
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const [local, remote] = createInMemoryLinkPair();
    manager.adoptLink(peer.nodeId, local, 'relay', self.nodeId);
    const stream = await remote.openStream(encodeJsonBytes({ type: 'future-kind' }));
    const info = await stream.closed;
    expect(info.reason).toBe('rst');
    expect(info.message).toBe('unknown-stream-type');
    const live = (
      manager as unknown as {
        state: { live: Map<string, { streams: number }> };
      }
    ).state.live.get(peer.nodeId);
    expect(live?.streams).toBe(0);
  });
});
