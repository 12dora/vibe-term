import { afterEach, describe, expect, test } from 'bun:test';
import { type LinkSession, createInMemoryLinkPair } from '@vibeterm/shared/link';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserStore } from '../auth/user-store';
import { encodeJsonBytes } from './ctl';
import { resetNodePauseForTests, setNodePaused } from './node-pause';
import { PATH_REFUSED_MS } from './path-policy';
import { PeerManager } from './peer-manager';
import type { PeerManagerState } from './peer-manager-state';
import type { LivePeer } from './peer-reconnect-wake';
import { dummyUplink, echoQuiesceCaps } from './peer-test-fixtures';
import { DirectDialLimiter } from './peer-ws-race';
import { ImmediateScheduler, seedNodeIdentity, seedUser, waitUntil } from './test-support';
import type { PooledUplink } from './types';
import {
  UplinkRelayDrain,
  adoptRelayStreamOwner,
  bindRelayStreamClient,
} from './uplink-relay-drain';

type LinkInfo = { transport: string | null; hasOpenDc?: boolean };

function internals(manager: PeerManager): { state: PeerManagerState } {
  return manager as unknown as { state: PeerManagerState };
}

function pathOf(manager: PeerManager, peerId: string, session: LinkSession): LivePeer | undefined {
  const { state } = internals(manager);
  const rows = [state.live.get(peerId), ...(state.standby.get(peerId) ?? [])];
  return rows.find((row) => row?.session === session);
}

function recordCtl(remote: LinkSession): Array<{ t?: string }> {
  const seen: Array<{ t?: string }> = [];
  remote.ctl.onMessage((bytes) => {
    seen.push(JSON.parse(new TextDecoder().decode(bytes)) as { t?: string });
  });
  return seen;
}

/** 旧对端（2.21.1）：在持有的候选 session 上 RST pending-measure。 */
function refuseStreams(remote: LinkSession, reason: string): void {
  remote.onStream((stream) => stream.reset(reason));
}

describe('PeerManager multi-path lifecycle', () => {
  const fixtures: Array<{ close: () => void; stop?: () => Promise<void> }> = [];
  afterEach(async () => {
    resetNodePauseForTests();
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
  });

  function setup(opts: { infos?: LinkInfo[]; endpoints?: string[]; wsCalls?: { n: number } }) {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: JSON.stringify(opts.endpoints ?? []),
      inventoryJson: '{}',
      directCapable: false,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    const scheduler = new ImmediateScheduler();
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store, async () => {
        throw new Error('no-relay');
      }),
      peerPort: 0,
      startServer: false,
      scheduler,
      connectTimeoutMs: 20,
      dialLimiter: new DirectDialLimiter(4),
      wsFactory: () => {
        if (opts.wsCalls) opts.wsCalls.n += 1;
        throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
      },
      onLinkInfo: (info) =>
        opts.infos?.push({ transport: info.transport, hasOpenDc: info.hasOpenDc }),
    });
    fixtures.push({ close, stop: () => manager.stop() });
    return { manager, scheduler, self, peer };
  }

  function adopt(
    manager: PeerManager,
    peerId: string,
    selfId: string,
    transport: 'dc' | 'ws-secure' | 'relay',
    opts: { caps?: boolean } = {}
  ): { local: LinkSession; remote: LinkSession } {
    const [local, remote] = createInMemoryLinkPair();
    fixtures.push({ close: () => remote.close('test') });
    if (opts.caps !== false) echoQuiesceCaps(remote);
    expect(manager.adoptLink(peerId, local, transport, selfId)).toBe(local);
    return { local, remote };
  }

  test('legacy pending-measure RST on the live: path refused, new streams move (A9)', async () => {
    const { manager, scheduler, self, peer } = setup({});
    const ws = adopt(manager, peer.nodeId, self.nodeId, 'ws-secure', { caps: false });
    const relay = adopt(manager, peer.nodeId, self.nodeId, 'relay', { caps: false });
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    refuseStreams(ws.remote, 'pending-measure');
    const link = await manager.getLink(peer.nodeId);
    expect(link).toBe(ws.local);
    const stream = await link.openStream(encodeJsonBytes({ type: 'keep' }));
    await stream.closed.catch(() => undefined);
    await waitUntil(() => manager.transportOf(peer.nodeId) === 'relay');
    expect(await manager.getLink(peer.nodeId)).toBe(relay.local);
    const wsPath = pathOf(manager, peer.nodeId, ws.local);
    expect(wsPath?.refusedUntil).toBe(scheduler.now() + PATH_REFUSED_MS);
  });

  test('pause closes live, standby and retiring paths with reason paused', async () => {
    const { manager, self, peer } = setup({});
    const relay = adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const ws = adopt(manager, peer.nodeId, self.nodeId, 'ws-secure');
    const dc = adopt(manager, peer.nodeId, self.nodeId, 'dc');
    const keep = await ws.local.openStream(encodeJsonBytes({ type: 'keep' }));
    ws.remote.ctl.send(encodeJsonBytes({ t: 'link.quiesce' }));
    await waitUntil(() => (internals(manager).state.retiring.get(peer.nodeId)?.size ?? 0) === 1);
    const reasons = Promise.all(
      [relay.local, ws.local, dc.local].map((link) => link.closed.then((info) => info.reason))
    );
    setNodePaused(peer.nodeId, true);
    manager.dropPausedPeer(peer.nodeId);
    expect(await reasons).toEqual(['paused', 'paused', 'paused']);
    expect(manager.transportOf(peer.nodeId)).toBeNull();
    expect(manager.linkDetailOf(peer.nodeId).paths ?? []).toEqual([]);
    expect(internals(manager).state.retiring.has(peer.nodeId)).toBe(false);
    void keep;
  });

  test('a standby that closes releases its ping timer and its rtc subscription', async () => {
    const { manager, scheduler, self, peer } = setup({});
    adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const live = internals(manager).state.live.get(peer.nodeId);
    for (let i = 0; i < 3; i += 1) live?.rtt.record(40, scheduler.now());
    let unsubscribed = 0;
    const [dcLocal, dcRemote] = createInMemoryLinkPair();
    echoQuiesceCaps(dcRemote);
    const registry = (
      manager as unknown as {
        registry: { registerPath: (input: Record<string, unknown>) => LinkSession | null };
      }
    ).registry;
    registry.registerPath({
      session: dcLocal,
      peerNodeId: peer.nodeId,
      transport: 'dc',
      initiatedBy: self.nodeId,
      gen: internals(manager).state.generation,
      meta: {
        unsubRtc: () => {
          unsubscribed += 1;
        },
      },
    });
    const dcPath = pathOf(manager, peer.nodeId, dcLocal);
    expect(dcPath?.role).toBe('standby');
    expect(dcPath?.pingTimer).not.toBeNull();
    dcRemote.close('gone');
    await waitUntil(() => pathOf(manager, peer.nodeId, dcLocal) === undefined);
    expect(dcPath?.pingTimer).toBeNull();
    expect(dcPath?.unsubRtc).toBeNull();
    expect(unsubscribed).toBe(1);
  });

  test('a DC that starts retiring drops its rtc subscription at once (new offers not swallowed)', async () => {
    const { manager, scheduler, self, peer } = setup({});
    adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const live = internals(manager).state.live.get(peer.nodeId);
    for (let i = 0; i < 3; i += 1) live?.rtt.record(40, scheduler.now());
    let unsubscribed = 0;
    const [dcLocal, dcRemote] = createInMemoryLinkPair();
    fixtures.push({ close: () => dcRemote.close('test') });
    echoQuiesceCaps(dcRemote);
    const registry = (
      manager as unknown as {
        registry: { registerPath: (input: Record<string, unknown>) => LinkSession | null };
      }
    ).registry;
    registry.registerPath({
      session: dcLocal,
      peerNodeId: peer.nodeId,
      transport: 'dc',
      initiatedBy: self.nodeId,
      gen: internals(manager).state.generation,
      meta: {
        unsubRtc: () => {
          unsubscribed += 1;
        },
      },
    });
    const dcPath = pathOf(manager, peer.nodeId, dcLocal);
    await dcLocal.openStream(encodeJsonBytes({ type: 'keep' }));
    dcRemote.ctl.send(encodeJsonBytes({ t: 'link.quiesce' }));
    await waitUntil(() => dcPath?.retiring === true);
    expect(dcPath?.finishRetired).toBe(false);
    expect(unsubscribed).toBe(1);
  });

  test('a standby DC opening or closing reports hasOpenDc without a live change', async () => {
    const infos: LinkInfo[] = [];
    const { manager, scheduler, self, peer } = setup({ infos });
    adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const live = internals(manager).state.live.get(peer.nodeId);
    for (let i = 0; i < 3; i += 1) live?.rtt.record(40, scheduler.now());
    const mark = infos.length;
    const dc = adopt(manager, peer.nodeId, self.nodeId, 'dc');
    expect(manager.transportOf(peer.nodeId)).toBe('relay');
    expect(infos.slice(mark)).toEqual([{ transport: 'relay', hasOpenDc: true }]);
    const mark2 = infos.length;
    dc.remote.close('gone');
    await waitUntil(() => infos.length > mark2);
    expect(infos.slice(mark2)).toEqual([{ transport: 'relay', hasOpenDc: false }]);
  });

  test('a background ws-secure failure next to a relay live is recorded for nodes show', async () => {
    const wsCalls = { n: 0 };
    const { manager, scheduler, self, peer } = setup({
      endpoints: ['ws://10.0.0.9:39001/peer'],
      wsCalls,
    });
    adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const now = scheduler.now();
    internals(manager).state.peerActivity.set(peer.nodeId, { linkedAt: now, streamAt: now });
    manager.notifyPeerEndpointsChanged(peer.nodeId);
    await waitUntil(() => wsCalls.n === 1, 2_000);
    await waitUntil(() => manager.linkDetailOf(peer.nodeId).directFailure?.ws != null, 2_000);
    const failure = manager.linkDetailOf(peer.nodeId).directFailure;
    expect(failure?.ws).toMatch(/refused|10\.0\.0\.9/);
    expect(manager.transportOf(peer.nodeId)).toBe('relay');
  });

  test('path switch (A15): a lost live does not migrate streams, a still-open live does', async () => {
    const { manager, self, peer } = setup({});
    const events: Array<{ fromTransport: string; toTransport: string }> = [];
    manager.onPathSwitch((event) => events.push(event));
    const ws = adopt(manager, peer.nodeId, self.nodeId, 'ws-secure');
    adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    ws.remote.close('test');
    await waitUntil(() => manager.transportOf(peer.nodeId) === 'relay');
    expect(events).toEqual([]);
    const ws2 = adopt(manager, peer.nodeId, self.nodeId, 'ws-secure');
    expect(await manager.getLink(peer.nodeId)).toBe(ws2.local);
    expect(events.map((e) => `${e.fromTransport}>${e.toTransport}`)).toEqual(['relay>ws-secure']);
  });

  test('a multi-path link.hello arriving after the second path re-runs the initial choice', async () => {
    const { manager, self, peer } = setup({});
    const relay = adopt(manager, peer.nodeId, self.nodeId, 'relay', { caps: false });
    adopt(manager, peer.nodeId, self.nodeId, 'ws-secure', { caps: false });
    expect(manager.transportOf(peer.nodeId)).toBe('relay');
    relay.remote.ctl.send(encodeJsonBytes({ t: 'link.hello', caps: ['quiesce', 'multi-path'] }));
    await waitUntil(() => manager.transportOf(peer.nodeId) === 'ws-secure');
  });

  test('each side sends exactly one link.hello per session', async () => {
    const { manager, self, peer } = setup({});
    const [local, remote] = createInMemoryLinkPair();
    fixtures.push({ close: () => remote.close('test') });
    const seen = recordCtl(remote);
    expect(manager.adoptLink(peer.nodeId, local, 'relay', self.nodeId)).toBe(local);
    remote.ctl.send(encodeJsonBytes({ t: 'link.hello', caps: ['quiesce', 'multi-path'] }));
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen.filter((msg) => msg.t === 'link.hello')).toHaveLength(1);
  });

  test('a retiring uplink retires the relay paths it carries; live moves on', async () => {
    const { manager, scheduler, self, peer } = setup({});
    const relay = adopt(manager, peer.nodeId, self.nodeId, 'relay');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const live = internals(manager).state.live.get(peer.nodeId);
    for (let i = 0; i < 3; i += 1) live?.rtt.record(40, scheduler.now());
    const ws = adopt(manager, peer.nodeId, self.nodeId, 'ws-secure');
    expect(manager.transportOf(peer.nodeId)).toBe('relay');
    const client = { uplinkUrl: 'https://relay-old.example', stop: async () => {} };
    const carrier = {};
    bindRelayStreamClient(carrier, client);
    adoptRelayStreamOwner(carrier, relay.local);
    const drain = new UplinkRelayDrain({ scheduler, log: () => {} });
    drain.retire(client as unknown as PooledUplink);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    expect(await manager.getLink(peer.nodeId)).toBe(ws.local);
    expect(internals(manager).state.retiring.get(peer.nodeId)?.size).toBe(1);
  });
});
