import { afterEach, describe, expect, test } from 'bun:test';
import { type LinkSession, createInMemoryLinkPair } from '@vibeterm/shared/link';
import { encodeCtlMessage } from './ctl';
import { PathSelector, defaultRouteModeHolder } from './path-selector';
import {
  DC_STABLE_HOLD_CAP,
  UnstableDcBackoff,
  noteIncomingRouteClose,
  notePeerDcStableHold,
  peerSupportsDcStableHold,
  resetDcStableHoldForTests,
  settleEstablishedDcDrop,
  unstableCooldownMs,
} from './peer-dc-proof';
import { noteDialDcFailure } from './peer-dialer-dc-gate';
import { PeerEndpointBackoff } from './peer-endpoint-backoff';
import { PeerLinkDrain } from './peer-link-drain';
import { PeerLiveRegistry } from './peer-live-registry';
import { createPeerManagerState } from './peer-manager-state';
import { openPathsOf } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import { resetDcLinkProofForTests } from './rtc/dc-link-proof';
import { RTC_DIAL_BREAKER_HEALTHY_MS, RtcDialBreaker } from './rtc/rtc-dial-breaker';
import { ImmediateScheduler } from './test-support';
import type { MeshIdentity, PeerTransportKind } from './types';

const SELF = 'aa'.repeat(16);
const PEER = 'bb'.repeat(16);
const HTTP_OPEN = new TextEncoder().encode(
  JSON.stringify({ type: 'http', method: 'GET', path: '/' })
);

afterEach(() => {
  resetDcLinkProofForTests();
  resetDcStableHoldForTests();
});

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function waitForCtl(remote: LinkSession, type: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type}`)), 1_000);
    remote.ctl.onMessage((bytes) => {
      let msg: { t?: string };
      try {
        msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string };
      } catch {
        return;
      }
      if (msg.t !== type) return;
      clearTimeout(timer);
      resolve(msg.t);
    });
  });
}

type FailureCall = { kind: string; attempt?: string };
type UnstableCall = { peer: string; cooldownMs: number };

function makeHarness() {
  const scheduler = new ImmediateScheduler();
  const identity = { nodeId: SELF, edSecretKey: new Uint8Array(64) } as MeshIdentity;
  const state = createPeerManagerState({
    identity,
    userStore: {
      getCert: () => ({ userId: 'user-1', revokedLogSeq: null }),
    } as never,
    uplink: { userId: 'user-1', rttMs: null, resetBackoff() {} } as never,
    scheduler,
    endpointBackoff: new PeerEndpointBackoff({ now: () => scheduler.now() }),
  });
  const failures: FailureCall[] = [];
  const unstableCalls: UnstableCall[] = [];
  const refusals: Array<number | null> = [];
  const established: string[] = [];
  const wakes = new Map<
    string,
    { nextEligibleAt: number; verifyTokens: number; verifyRefillAt: number }
  >();
  const sendCtl = (live: LivePeer, msg: Record<string, unknown>) => {
    live.session.ctl.send(encodeCtlMessage(msg as { t: string }));
  };
  const late: { registry?: PeerLiveRegistry; selector?: PathSelector } = {};
  const drain = new PeerLinkDrain(state, {
    sendPeerCtl: sendCtl,
    extraHelloCaps: () => [],
    noteHelloCaps: () => {},
    onRerollRequest: () => {},
    evaluate: (nodeId, lost) => late.selector?.evaluate(nodeId, lost),
    pathsChanged: (nodeId, hadOpenDc) => late.registry?.pathsChanged(nodeId, hadOpenDc),
  });
  const breaker = {
    noteFailure: (_peer: string, kind: string, attemptId?: string) => {
      failures.push({ kind, attempt: attemptId });
    },
    noteUnstable: (peer: string, cooldownMs: number) => {
      unstableCalls.push({ peer, cooldownMs });
    },
    noteChannelEstablished: (_peer: string, attemptId?: string) => {
      if (attemptId) established.push(attemptId);
    },
    noteRemoteRefusal: (_peer: string, until: number | null) => {
      refusals.push(until);
    },
    isDisabled: () => false,
    snapshot: () => ({
      cooling: false,
      until: null,
      failures: 0,
      level: 0,
      lastFailureKind: null,
      disabled: false,
    }),
    reset: () => {},
    shouldTry: () => ({ allow: true, cooling: false, until: null, failures: 0, level: 0 }),
    shouldAcceptAnswer: () => true,
  };
  const registry = new PeerLiveRegistry(state, {
    idleMs: 60_000,
    maxConcurrentStreams: 8,
    dispatchHttp: () => undefined,
    onGatewaySession: null,
    onGatewaySessionClose: null,
    onLinkInfo: null,
    deps: {
      dcBreaker: breaker as never,
      sendPeerCtl: sendCtl,
      handlePeerCtl: () => {},
      sendPeerStatus: () => {},
      sendLinkHello: (live) => drain.sendLinkHello(live),
      restartQuiesce: (live) => drain.restartQuiesce(live),
      clearDirectFailure: () => {},
      retirePeer: (prev, reason) => drain.retirePeer(prev, reason),
      finishRetire: (live, reason) => drain.finishRetire(live, reason),
      armRetireTimer: (live, reason) => drain.armRetireTimer(live, reason),
      maybeFinishRetire: (live, reason) => drain.maybeFinishRetire(live, reason),
      nextDcAttemptId: () => 'dc:auto',
      armDcUpgradeRetry: () => {},
      cancelDcUpgradeRetry: () => {},
      ensureIncomingWakeGate: (id) => {
        let wake = wakes.get(id);
        if (!wake) {
          wake = { nextEligibleAt: 0, verifyTokens: 0, verifyRefillAt: 0 };
          wakes.set(id, wake);
        }
        return wake;
      },
      notifyTransport: () => {},
      notifyLive: () => {},
      evaluate: (nodeId, lost) => late.selector?.evaluate(nodeId, lost),
      allowsDirect: () => true,
      onPathScore: () => {},
    },
  });
  late.selector = new PathSelector({
    state,
    mode: defaultRouteModeHolder(),
    onLiveChanged: (peerId, next) => registry.onLiveChanged(peerId, next),
    retire: (path, reason) => drain.retirePeer(path, reason),
    closeForRelayMode: () => {},
    ensurePaths: () => {},
    dialRelay: async () => null,
    multiPath: () => false,
  });
  late.registry = registry;
  return {
    scheduler,
    state,
    registry,
    drain,
    breaker,
    failures,
    unstableCalls,
    established,
    refusals,
  };
}

function installRelayThenDc(h: ReturnType<typeof makeHarness>, attempt = 'dc:1', capable = true) {
  if (capable) notePeerDcStableHold(PEER);
  const [relay, relayPeer] = createInMemoryLinkPair();
  const [dc, dcPeer] = createInMemoryLinkPair();
  let relayReason: string | undefined;
  void relay.closed.then((info) => {
    relayReason = info.reason;
  });
  track(h, relay, 'relay', undefined, true);
  track(h, dc, 'dc', attempt);
  // 晚到的 DC 在 relay 未测出评分时即接管 live（A16）；relay 退成 standby，再由本端退役。
  const relayRow = openPathsOf(h.state, PEER).find((row) => row.session === relay);
  if (relayRow) h.drain.retirePeer(relayRow, 'replaced');
  return {
    relay,
    relayPeer,
    dc,
    dcPeer,
    relayReason: () => relayReason,
  };
}

describe('established DC loss is not a dial failure', () => {
  test('pre-establish timeout is still counted', () => {
    const calls: string[] = [];
    noteDialDcFailure({
      stopped: false,
      nodeId: PEER,
      err: new Error('timeout'),
      connectP: null,
      attemptId: 'dc:pre',
      peerInitiated: false,
      dcBreaker: {
        noteFailure: (_peer, kind) => {
          calls.push(kind ?? '');
          return { counted: true, opened: false, open: false };
        },
      },
    });
    expect(calls).toEqual(['timeout']);
  });

  test('capable peer: post-establish loss escalates and does not climb the dial breaker', async () => {
    const h = makeHarness();
    notePeerDcStableHold(PEER);
    const reasons = ['channel-closed', 'liveness-timeout', 'missed-pong'] as const;
    for (const reason of reasons) {
      trackDc(h, `dc:${reason}`);
      h.registry.dropPeer(PEER, reason);
      await flush();
      expect(h.state.live.has(PEER)).toBe(false);
    }
    expect(h.failures).toEqual([]);
    expect(h.unstableCalls.map((call) => call.cooldownMs)).toEqual([
      unstableCooldownMs(1),
      unstableCooldownMs(2),
      unstableCooldownMs(3),
    ]);
    trackDc(h, 'dc:timeout');
    h.registry.dropPeer(PEER, 'timeout');
    await flush();
    expect(h.failures).toEqual([{ kind: 'timeout', attempt: 'dc:timeout' }]);
  });

  test('route-close makes the following channel-closed uncounted and cooled', async () => {
    const h = makeHarness();
    trackDc(h, 'dc:route');
    const live = h.state.live.get(PEER);
    expect(live).toBeTruthy();
    noteIncomingRouteClose(
      h.breaker,
      live as LivePeer,
      { reason: 'route-measure-reject', retryAfterMs: 60_000 },
      h.scheduler.now()
    );
    h.registry.dropPeer(PEER, 'channel-closed');
    await flush();
    expect(h.failures).toEqual([]);
    expect(h.unstableCalls).toEqual([]);
    expect(h.refusals).toEqual([h.scheduler.now() + 60_000]);
  });

  test('old peer: post-establish loss still counts as a dial failure', async () => {
    const h = makeHarness();
    trackDc(h, 'dc:old');
    h.registry.dropPeer(PEER, 'channel-closed');
    await flush();
    expect(h.failures).toEqual([{ kind: 'channel-closed', attempt: 'dc:old' }]);
    expect(h.unstableCalls).toEqual([]);
  });

  test('short deaths escalate 60s, 2min, 4min and do not climb the dial breaker', async () => {
    const h = makeHarness();
    notePeerDcStableHold(PEER);
    for (let i = 0; i < 3; i += 1) {
      const [relay] = createInMemoryLinkPair();
      const [dc] = createInMemoryLinkPair();
      if (!h.state.live.has(PEER)) track(h, relay, 'relay', undefined, true);
      track(h, dc, 'dc', `dc:u${i}`);
      dc.close('channel-closed');
      await flush();
      expect(h.state.live.get(PEER)?.transport).toBe('relay');
    }
    expect(h.failures).toEqual([]);
    expect(h.unstableCalls.map((call) => call.cooldownMs)).toEqual([
      unstableCooldownMs(1),
      unstableCooldownMs(2),
      unstableCooldownMs(3),
    ]);
  });
});

describe('UnstableDcBackoff', () => {
  test('every short life escalates and only noteHealthy clears', () => {
    const backoff = new UnstableDcBackoff();
    expect(backoff.noteShortLife('p', 10_000)).toBe(unstableCooldownMs(1));
    expect(backoff.noteShortLife('p', 10_000)).toBe(unstableCooldownMs(2));
    backoff.noteHealthy('p');
    expect(backoff.noteShortLife('p', 10_000)).toBe(unstableCooldownMs(1));
    expect(backoff.noteShortLife('p', RTC_DIAL_BREAKER_HEALTHY_MS)).toBe(0);
    expect(unstableCooldownMs(8)).toBe(30 * 60 * 1000);
  });
});

describe('proven DC that dies at 10s', () => {
  test('one hour of 10s deaths stays a handful and does not climb the dial breaker', () => {
    let now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now, disableAfter: 10 });
    const unstable = new UnstableDcBackoff();
    notePeerDcStableHold('peer-b');
    let dials = 0;
    const end = now + 60 * 60 * 1000;
    while (now < end) {
      const decision = breaker.shouldTry('peer-b', now);
      if (!decision.allow) {
        now = (decision.until ?? now) + 1;
        continue;
      }
      dials += 1;
      const id = `dc:${dials}`;
      breaker.beginAttempt('peer-b', id);
      now += 2_000;
      breaker.noteChannelEstablished('peer-b', id, now);
      const openedAt = now;
      const live = {
        peerNodeId: 'peer-b',
        transport: 'dc',
        linkSinceAt: openedAt,
        dcLink: { proven: true },
      } as LivePeer;
      now += 10_100;
      settleEstablishedDcDrop({
        breaker,
        unstable,
        peer: 'peer-b',
        reason: 'channel-closed',
        attemptId: id,
        live,
        now,
      });
      now += 5_000;
    }
    const snap = breaker.snapshot('peer-b', now);
    expect(dials).toBeGreaterThan(2);
    expect(dials).toBeLessThanOrEqual(10);
    expect(snap.level).toBe(0);
    expect(snap.failures).toBe(0);
    expect(snap.disabled).toBe(false);
  });
});

describe('dc-stable-hold capability', () => {
  test('link.hello advertises the cap and a peer hello turns the hold on', async () => {
    const h = makeHarness();
    const [relay, relayPeer] = createInMemoryLinkPair();
    const seen: Array<{ t?: string; caps?: string[] }> = [];
    relayPeer.ctl.onMessage((bytes) => {
      seen.push(JSON.parse(new TextDecoder().decode(bytes)) as { t?: string; caps?: string[] });
    });
    track(h, relay, 'relay');
    await flush();
    expect(
      seen.some((msg) => msg.t === 'link.hello' && msg.caps?.includes(DC_STABLE_HOLD_CAP))
    ).toBe(true);
    const live = h.state.live.get(PEER);
    h.drain.handleLinkCtl(live!, 'link.hello', {
      t: 'link.hello',
      caps: ['quiesce', DC_STABLE_HOLD_CAP],
    });
    expect(peerSupportsDcStableHold(PEER)).toBe(true);
  });

  test('without the cap, quiesce acks retire immediately and the death counts', async () => {
    const h = makeHarness();
    const link = installRelayThenDc(h, 'dc:old', false);
    const retiring = [...(h.state.retiring.get(PEER) ?? [])][0];
    retiring!.gotQuiesceAck = true;
    retiring!.gotPeerQuiesce = true;
    h.drain.maybeFinishRetire(retiring!);
    expect(retiring!.finishRetired).toBe(true);
    await flush();
    expect(link.relayReason()).toBe('replaced');
    link.dc.close('channel-closed');
    await flush();
    expect(h.failures).toEqual([{ kind: 'channel-closed', attempt: 'dc:old' }]);
    expect(h.unstableCalls).toEqual([]);
  });

  test('a beside relay dial does not replace the live DC', () => {
    const h = makeHarness();
    const [dc] = createInMemoryLinkPair();
    track(h, dc, 'dc', 'dc:live');
    const [relay] = createInMemoryLinkPair();
    track(h, relay, 'relay');
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    expect(standbySessions(h)).toEqual([relay]);
  });

  test('side relay dispatches inbound streams and answers one ping without becoming live', async () => {
    const h = makeHarness();
    const [dc] = createInMemoryLinkPair();
    track(h, dc, 'dc', 'dc:live');
    const [relay, remote] = createInMemoryLinkPair();
    track(h, relay, 'relay');
    const pong = waitForCtl(remote, 'pong');
    remote.ctl.send(encodeCtlMessage({ t: 'ping', sentAt: 7 }));
    expect(await pong).toBe('pong');
    const stream = await remote.openStream(HTTP_OPEN);
    const info = await stream.closed;
    expect(info.reason).toBe('rst');
    expect(info.message).toBe('http-not-configured');
    expect(h.state.live.get(PEER)?.session).toBe(dc);
    expect(standbySessions(h)).toEqual([relay]);
  });

  test('DC death promotes the side relay to live instead of closing it', async () => {
    const h = makeHarness();
    const [dc] = createInMemoryLinkPair();
    track(h, dc, 'dc', 'dc:live');
    const [relay, remote] = createInMemoryLinkPair();
    let closed = false;
    void relay.closed.then(() => {
      closed = true;
    });
    track(h, relay, 'relay');
    dc.close('channel-closed');
    await flush();
    expect(closed).toBe(false);
    expect(standbySessions(h)).toEqual([]);
    expect(h.state.live.get(PEER)?.session).toBe(relay);
    expect(h.state.live.get(PEER)?.transport).toBe('relay');
    const pong = waitForCtl(remote, 'pong');
    remote.ctl.send(encodeCtlMessage({ t: 'ping', sentAt: 8 }));
    expect(await pong).toBe('pong');
    const stream = await remote.openStream(HTTP_OPEN);
    expect((await stream.closed).message).toBe('http-not-configured');
  });

  test('revoking the peer closes the side relay instead of promoting it', async () => {
    const h = makeHarness();
    const [dc] = createInMemoryLinkPair();
    track(h, dc, 'dc', 'dc:live');
    const [relay] = createInMemoryLinkPair();
    track(h, relay, 'relay');
    h.registry.dropPeer(PEER, 'revoked');
    await flush();
    expect(standbySessions(h)).toEqual([]);
    expect(h.state.live.get(PEER)?.session).not.toBe(relay);
    expect((await relay.closed).reason).toBe('revoked');
  });

  test('a DC that lives through the healthy window clears the next strike', async () => {
    const h = makeHarness();
    notePeerDcStableHold(PEER);
    const [first, firstPeer] = createInMemoryLinkPair();
    track(h, first, 'dc', 'dc:first');
    first.close('channel-closed');
    await flush();
    const [second, secondPeer] = createInMemoryLinkPair();
    answerPings(secondPeer);
    track(h, second, 'dc', 'dc:second');
    h.scheduler.advance(RTC_DIAL_BREAKER_HEALTHY_MS);
    await flush();
    second.close('channel-closed');
    await flush();
    const [third] = createInMemoryLinkPair();
    track(h, third, 'dc', 'dc:third');
    third.close('channel-closed');
    await flush();
    expect(h.unstableCalls.map((call) => call.cooldownMs)).toEqual([
      unstableCooldownMs(1),
      unstableCooldownMs(1),
    ]);
    void firstPeer;
  });
});

function answerPings(remote: LinkSession): void {
  remote.ctl.onMessage((bytes) => {
    let msg: { t?: string; sentAt?: number };
    try {
      msg = JSON.parse(new TextDecoder().decode(bytes)) as { t?: string; sentAt?: number };
    } catch {
      return;
    }
    if (msg.t !== 'ping') return;
    remote.ctl.send(encodeCtlMessage({ t: 'pong', sentAt: msg.sentAt }));
  });
}

function track(
  h: ReturnType<typeof makeHarness>,
  session: LinkSession,
  transport: PeerTransportKind,
  attempt?: string,
  quiesceCapable = false
): LinkSession | null {
  return h.registry.registerPath({
    session,
    peerNodeId: PEER,
    transport,
    initiatedBy: SELF,
    gen: 0,
    meta: { dcAttemptId: attempt, quiesceCapable },
  });
}

function standbySessions(h: ReturnType<typeof makeHarness>): LinkSession[] {
  return [...(h.state.standby.get(PEER) ?? [])].map((row) => row.session);
}

function trackDc(
  h: ReturnType<typeof makeHarness>,
  attempt: string
): [LinkSession, LinkSession, LinkSession] {
  const [dc, dcPeer] = createInMemoryLinkPair();
  track(h, dc, 'dc', attempt);
  return [dc, dcPeer, dc];
}
