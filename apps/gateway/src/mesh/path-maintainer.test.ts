import { describe, expect, test } from 'bun:test';
import type { LinkSession } from '@vibeterm/shared/link';
import type { MeshRouteMode } from '@vibeterm/shared/net';
import { PathMaintainer } from './path-maintainer';
import {
  PATH_DIAL_BACKOFF_CAP_MS,
  PATH_DIAL_BACKOFF_MS,
  PATH_DIAL_MAX_INFLIGHT,
} from './path-policy';
import { PEER, addTestPath, pathTestState, seedScore } from './path-test-fixtures';
import { PEER_IDLE_MS } from './peer-manager-state';
import type { PeerTransportKind } from './types';

type HarnessOpts = {
  mode?: MeshRouteMode;
  lan?: boolean;
  multiPath?: boolean;
  trusted?: boolean;
  paused?: boolean;
  canDial?: (transport: PeerTransportKind) => boolean;
};

function harness(opts: HarnessOpts = {}) {
  const clock = { now: 1_000_000 };
  const state = pathTestState(clock);
  const dials: PeerTransportKind[] = [];
  const dialCalls: Array<{ peer: string; transport: PeerTransportKind; secondRelay: boolean }> = [];
  const pending: Array<(session: LinkSession | null) => void> = [];
  let mode: MeshRouteMode = opts.mode ?? 'auto';
  const maintainer = new PathMaintainer({
    state,
    mode: () => mode,
    isTrusted: () => opts.trusted !== false,
    isPaused: () => opts.paused === true,
    isLanClass: () => opts.lan === true,
    multiPath: () => opts.multiPath !== false,
    canDial: (_peer, transport) => opts.canDial?.(transport) ?? true,
    dial: (peer, transport, dialOpts) => {
      dials.push(transport);
      dialCalls.push({ peer, transport, secondRelay: dialOpts?.secondRelay === true });
      return new Promise((resolve) => pending.push(resolve));
    },
  });
  const activate = () => {
    state.peerActivity.set(PEER, { linkedAt: clock.now, streamAt: clock.now });
  };
  return {
    clock,
    state,
    maintainer,
    dials,
    dialCalls,
    pending,
    activate,
    setMode: (next: MeshRouteMode) => {
      mode = next;
    },
  };
}

async function settleAll(pending: Array<(session: LinkSession | null) => void>): Promise<void> {
  for (const resolve of pending.splice(0)) resolve(null);
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

describe('PathMaintainer.ensurePaths', () => {
  test('an active peer gets every missing transport dialed in the background', () => {
    const h = harness();
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dials.sort()).toEqual(['dc', 'relay']);
  });

  test('an idle peer (no user stream within PEER_IDLE_MS) gets no standbys', () => {
    const h = harness();
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const streamAt = h.clock.now - PEER_IDLE_MS;
    h.state.peerActivity.set(PEER, { linkedAt: h.clock.now, streamAt });
    h.maintainer.ensurePaths(PEER);
    expect(h.dials).toEqual([]);
  });

  test('a peer with user streams open right now is active', () => {
    const h = harness();
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    ws.streams = 1;
    h.maintainer.ensurePaths(PEER);
    expect(h.dials.length).toBe(2);
  });

  test('LAN-class live: no standbys are maintained', () => {
    const h = harness({ lan: true });
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dials).toEqual([]);
  });

  test('a peer without the multi-path capability keeps single-session behaviour', () => {
    const h = harness({ multiPath: false });
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dials).toEqual([]);
    // 显式的 DC 重试 / 探测 / 模式要求（force）不受 multi-path 门限制（R1 #2）。
    h.maintainer.ensurePaths(PEER, { only: 'dc', force: true });
    expect(h.dials).toEqual(['dc']);
  });

  test('no live path: the foreground dial owns it, ensurePaths does nothing', () => {
    const h = harness();
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dials).toEqual([]);
  });

  test('mode relay dials only relay; mode direct skips relay while a direct path exists', () => {
    const relayMode = harness({ mode: 'relay' });
    addTestPath(relayMode.state, { transport: 'dc', at: relayMode.clock.now });
    relayMode.activate();
    relayMode.maintainer.ensurePaths(PEER);
    expect(relayMode.dials).toEqual(['relay']);
    const directMode = harness({ mode: 'direct' });
    addTestPath(directMode.state, { transport: 'dc', at: directMode.clock.now });
    directMode.activate();
    directMode.maintainer.ensurePaths(PEER);
    expect(directMode.dials).toEqual(['ws-secure']);
  });

  test('one dial in flight per (peer, transport)', () => {
    const h = harness();
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER);
    h.maintainer.ensurePaths(PEER);
    expect(h.dials.sort()).toEqual(['dc', 'relay']);
    expect(h.maintainer.hasInflight(PEER, 'dc')).toBe(true);
    expect(h.maintainer.hasInflight(PEER, 'ws-secure')).toBe(false);
  });

  test('a failed dial backs off that transport only', async () => {
    const h = harness();
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER);
    await settleAll(h.pending);
    h.dials.length = 0;
    h.maintainer.ensurePaths(PEER);
    expect(h.dials).toEqual([]);
    h.clock.now += PATH_DIAL_BACKOFF_MS;
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dials.sort()).toEqual(['dc', 'relay']);
  });

  test('force skips the activity and LAN gates (DC retry, relay mode)', () => {
    const h = harness({ lan: true });
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.maintainer.ensurePaths(PEER, { only: 'dc', force: true });
    expect(h.dials).toEqual(['dc']);
  });

  test('an open path of a transport (live or standby) is never redialed', () => {
    const h = harness();
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dials).toEqual([]);
  });

  test('scanAll covers every peer with a live path', () => {
    const h = harness();
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    h.activate();
    h.maintainer.scanAll();
    expect(h.dials.sort()).toEqual(['dc', 'ws-secure']);
  });

  test('untrusted, paused or refused (canDial) transports are not dialed, even with force', () => {
    for (const opts of [{ trusted: false }, { paused: true }]) {
      const h = harness(opts);
      addTestPath(h.state, { transport: 'relay', at: h.clock.now });
      h.activate();
      h.maintainer.ensurePaths(PEER);
      h.maintainer.ensurePaths(PEER, { only: 'dc', force: true });
      expect(h.dials).toEqual([]);
    }
    const refused = harness({ canDial: (transport) => transport !== 'dc' });
    addTestPath(refused.state, { transport: 'relay', at: refused.clock.now });
    refused.activate();
    refused.maintainer.ensurePaths(PEER);
    refused.maintainer.ensurePaths(PEER, { only: 'dc', force: true });
    expect(refused.dials).toEqual(['ws-secure']);
  });

  test('background dials across peers are capped at PATH_DIAL_MAX_INFLIGHT; force is not', () => {
    const h = harness();
    const peers = Array.from({ length: PATH_DIAL_MAX_INFLIGHT + 2 }, (_, i) =>
      `${i}`.padStart(32, 'c')
    );
    for (const peer of peers) {
      addTestPath(h.state, { transport: 'relay', at: h.clock.now, peer });
      h.state.peerActivity.set(peer, { linkedAt: h.clock.now, streamAt: h.clock.now });
      h.maintainer.ensurePaths(peer, { only: 'dc' });
    }
    expect(h.dials).toHaveLength(PATH_DIAL_MAX_INFLIGHT);
    h.maintainer.ensurePaths(peers[peers.length - 1] as string, { only: 'dc', force: true });
    expect(h.dials).toHaveLength(PATH_DIAL_MAX_INFLIGHT + 1);
  });

  test('forget drops backoff and ignores the result of a dial that was in flight', async () => {
    const h = harness();
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER, { only: 'dc' });
    h.maintainer.forget(PEER);
    await settleAll(h.pending);
    h.maintainer.ensurePaths(PEER, { only: 'dc' });
    expect(h.dials).toEqual(['dc', 'dc']);
  });

  test('a better relay chosen by presence is dialed once as a second relay path', async () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    relay.viaRelay = 'https://relay-sh.example';
    seedScore(relay, 300, h.clock.now);
    addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    let choice = { url: 'https://relay-jp.example', role: 'secondary', scoreMs: 120 };
    (h.state as { relayPresence?: unknown }).relayPresence = {
      chooseRelay: () => choice,
      primaryUrl: () => 'https://relay-sh.example',
    };
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dialCalls).toEqual([{ peer: PEER, transport: 'relay', secondRelay: true }]);
    await settleAll(h.pending);
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.clock.now += PATH_DIAL_BACKOFF_MS * 6;
    h.maintainer.ensurePaths(PEER);
    expect(h.dialCalls).toHaveLength(1);
    h.clock.now += PATH_DIAL_BACKOFF_CAP_MS;
    seedScore(relay, 300, h.clock.now);
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dialCalls).toHaveLength(2);
    await settleAll(h.pending);
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.clock.now += PATH_DIAL_BACKOFF_CAP_MS * 2;
    seedScore(relay, 300, h.clock.now);
    h.activate();
    choice = { url: 'https://relay-sh.example', role: 'primary', scoreMs: 80 };
    h.maintainer.ensurePaths(PEER);
    expect(h.dialCalls).toHaveLength(2);
  });

  test('a better relay is not marked tried while the dial is gated (slots full)', async () => {
    let allowRelay = false;
    const h = harness({ canDial: (transport) => transport !== 'relay' || allowRelay });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    relay.viaRelay = 'https://relay-sh.example';
    seedScore(relay, 300, h.clock.now);
    addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    (h.state as { relayPresence?: unknown }).relayPresence = {
      chooseRelay: () => ({ url: 'https://relay-jp.example', role: 'secondary', scoreMs: 120 }),
      primaryUrl: () => 'https://relay-sh.example',
    };
    h.activate();
    h.maintainer.ensurePaths(PEER);
    expect(h.dialCalls).toEqual([]);
    allowRelay = true;
    h.maintainer.ensurePaths(PEER);
    expect(h.dialCalls).toEqual([{ peer: PEER, transport: 'relay', secondRelay: true }]);
  });

  test('dispose: a dial still in flight does not write backoff afterwards', async () => {
    const h = harness();
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    h.activate();
    h.maintainer.ensurePaths(PEER, { only: 'dc' });
    h.maintainer.dispose();
    await settleAll(h.pending);
    h.maintainer.ensurePaths(PEER, { only: 'dc' });
    expect(h.dials).toEqual(['dc', 'dc']);
  });
});
