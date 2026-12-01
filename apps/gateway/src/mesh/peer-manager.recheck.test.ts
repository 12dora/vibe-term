import { afterEach, describe, expect, test } from 'bun:test';
import { type LinkSession, createInMemoryLinkPair } from '@vibeterm/shared/link';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserStore } from '../auth/user-store';
import { PEER_UPGRADE_SCAN_MS, PeerManager } from './peer-manager';
import { dummyUplink } from './peer-test-fixtures';
import { ImmediateScheduler, seedNodeIdentity, seedUser, waitUntil } from './test-support';

type LiveRow = {
  session: LinkSession;
  transport: string;
  rttMs: number | null;
  rttSamples: number;
  linkSinceAt: number;
};

type Internals = {
  state: { live: Map<string, LiveRow> };
  routes: { hasCandidate(peerId: string): boolean };
  dialer: {
    dialWsReroll(nodeId: string, from?: string): Promise<LinkSession | null>;
    dial(nodeId: string): Promise<LinkSession>;
  };
  reroll: { deps: { hasWsRerollInflight?: (nodeId: string) => boolean } };
};

describe('PeerManager drives the ws-secure recheck from the real scan', () => {
  const fixtures: Array<{ close: () => void; stop?: () => Promise<void> }> = [];
  afterEach(async () => {
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
  });

  function setup(factory: (nodeId: string) => Promise<LinkSession | null>) {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const a = seedNodeIdentity(store, 'user-1');
    const b = seedNodeIdentity(store, 'user-1');
    const [self, peer] = a.nodeId < b.nodeId ? [a, b] : [b, a];
    const scheduler = new ImmediateScheduler();
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store),
      peerPort: 0,
      startServer: false,
      scheduler,
      linkFactory: (nodeId) => factory(nodeId),
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const [dcLocal, dcRemote] = createInMemoryLinkPair();
    fixtures.push({ close: () => dcRemote.close('test') });
    expect(manager.adoptLink(peer.nodeId, dcLocal, 'dc', self.nodeId)).toBe(dcLocal);
    const internals = manager as unknown as Internals;
    const live = internals.state.live.get(peer.nodeId);
    if (!live) throw new Error('expected live dc');
    live.rttMs = 230;
    live.rttSamples = 5;
    live.linkSinceAt = scheduler.now() - 120_000;
    return { manager, scheduler, self, peer, internals, dcLocal };
  }

  function fireScan(scheduler: ImmediateScheduler): void {
    for (const handle of scheduler.intervals) {
      if (!handle.cleared && handle.ms === PEER_UPGRADE_SCAN_MS) handle.fn();
    }
  }

  test('15 s 扫描对 live DC 拨 ws-secure 复测', async () => {
    const dials: string[] = [];
    const h = setup(async (nodeId) => {
      dials.push(nodeId);
      return null;
    });
    await h.manager.start();
    expect(dials).toEqual([]);
    fireScan(h.scheduler);
    await waitUntil(() => dials.length > 0, 2_000);
    expect(dials).toEqual([h.peer.nodeId]);
    fireScan(h.scheduler);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dials).toHaveLength(1);
  });

  test("dialWsReroll(id, 'dc') 绕过 rank 地板并持有为 recheck 候选；普通 dial 不拨 ws", async () => {
    const pairs: LinkSession[] = [];
    let factoryCalls = 0;
    const h = setup(async () => {
      factoryCalls += 1;
      const [local, remote] = createInMemoryLinkPair();
      pairs.push(local);
      fixtures.push({ close: () => remote.close('test') });
      return local;
    });
    await h.internals.dialer.dial(h.peer.nodeId).catch(() => null);
    expect(factoryCalls).toBe(0);
    expect(h.internals.reroll.deps.hasWsRerollInflight?.(h.peer.nodeId)).toBe(false);

    const result = await h.internals.dialer.dialWsReroll(h.peer.nodeId, 'dc');
    expect(factoryCalls).toBe(1);
    expect(result).toBe(h.dcLocal);
    expect(h.internals.state.live.get(h.peer.nodeId)?.transport).toBe('dc');
    expect(h.internals.routes.hasCandidate(h.peer.nodeId)).toBe(true);
    expect(h.internals.reroll.deps.hasWsRerollInflight?.(h.peer.nodeId)).toBe(true);
  });
});
