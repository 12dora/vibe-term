import { describe, expect, test } from 'bun:test';
import { PATH_LIVE_DWELL_MS, PATH_REFUSED_MS } from './path-policy';
import { PathSelector } from './path-selector';
import {
  PEER,
  SELF,
  addTestPath,
  modeHolder,
  pathTestState,
  seedScore,
} from './path-test-fixtures';
import type { PeerManagerState } from './peer-manager-state';
import { detachOpenPath } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';

type HarnessOpts = {
  mode?: 'auto' | 'direct' | 'relay';
  selfId?: string;
  multiPath?: boolean;
  trusted?: boolean;
  dialRelay?: (state: PeerManagerState) => LivePeer | null;
};

function harness(opts: HarnessOpts = {}) {
  const clock = { now: 100_000 };
  const state = pathTestState(clock, opts.selfId ?? SELF);
  const mode = modeHolder(opts.mode ?? 'auto');
  const retired: Array<{ path: LivePeer; reason: string }> = [];
  const relayClosed: LivePeer[] = [];
  const changes: Array<LivePeer | null> = [];
  const reasons: string[] = [];
  const retire = (path: LivePeer, reason: string) => {
    detachOpenPath(state, path);
    path.retiring = true;
    retired.push({ path, reason });
  };
  const selector = new PathSelector({
    state,
    mode,
    onLiveChanged: (_peer, next, _prev, reason) => {
      changes.push(next);
      reasons.push(reason);
    },
    retire,
    closeForRelayMode: (path) => {
      relayClosed.push(path);
      retire(path, 'route-relay');
    },
    ensurePaths: () => undefined,
    dialRelay: async () => opts.dialRelay?.(state)?.session ?? null,
    multiPath: () => opts.multiPath !== false,
    isTrusted: () => opts.trusted !== false,
  });
  return { clock, state, mode, selector, retired, relayClosed, changes, reasons };
}

/** 每 5 s 一次评估（模拟 pong），并给每条路径记同样的样本。 */
function tick(
  h: { clock: { now: number }; selector: PathSelector },
  rows: Array<[LivePeer, number]>,
  times: number
): void {
  for (let i = 0; i < times; i += 1) {
    h.clock.now += 5_000;
    for (const [path, ms] of rows) path.rtt.record(ms, h.clock.now);
    h.selector.evaluate(PEER);
  }
}

function liveOf(state: PeerManagerState): LivePeer | undefined {
  return state.live.get(PEER);
}

describe('PathSelector', () => {
  test('no live: installs the lowest-scored eligible path', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    seedScore(dc, 250, h.clock.now);
    seedScore(ws, 94, h.clock.now);
    detachOpenPath(h.state, dc);
    h.selector.evaluate(PEER, dc);
    expect(liveOf(h.state)).toBe(ws);
    expect(ws.role).toBe('live');
  });

  test('no live and nothing measured: rank breaks the tie (dc > ws-secure > relay)', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    detachOpenPath(h.state, relay);
    h.selector.evaluate(PEER, relay);
    expect(liveOf(h.state)).toBe(dc);
    expect(ws.role).toBe('standby');
  });

  test('switches only after three wins spanning 15 s', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    // live 已测出评分：之后的切换走 D3 第 3 步（未测量的 live 由 A16 初选规则处理）。
    seedScore(relay, 101, h.clock.now);
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    tick(
      h,
      [
        [relay, 101],
        [ws, 94],
      ],
      5
    );
    expect(liveOf(h.state)).toBe(relay);
    tick(
      h,
      [
        [relay, 101],
        [ws, 94],
      ],
      1
    );
    expect(liveOf(h.state)).toBe(ws);
    expect(relay.role).toBe('standby');
    expect(h.state.standby.get(PEER)?.has(relay)).toBe(true);
  });

  test('waits for 30 s of live dwell before a faster switch', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    seedScore(relay, 101, h.clock.now, 12);
    seedScore(ws, 94, h.clock.now, 12);
    tick(
      h,
      [
        [relay, 101],
        [ws, 94],
      ],
      5
    );
    expect(h.clock.now - relay.liveSinceAt).toBeLessThan(PATH_LIVE_DWELL_MS);
    expect(liveOf(h.state)).toBe(relay);
    tick(
      h,
      [
        [relay, 101],
        [ws, 94],
      ],
      1
    );
    expect(liveOf(h.state)).toBe(ws);
  });

  test('a margin within 5 % never switches', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    seedScore(relay, 98, h.clock.now);
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    tick(
      h,
      [
        [relay, 98],
        [ws, 94],
      ],
      20
    );
    expect(liveOf(h.state)).toBe(relay);
  });

  test('a non-winning evaluation resets that candidate streak', () => {
    const h = harness();
    h.clock.now -= PATH_LIVE_DWELL_MS;
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.clock.now += PATH_LIVE_DWELL_MS;
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    seedScore(dc, 250, h.clock.now, 12);
    tick(h, [[ws, 94]], 3);
    tick(
      h,
      [
        [ws, 400],
        [ws, 400],
        [ws, 400],
        [ws, 400],
      ],
      1
    );
    expect(ws.rtt.score(h.clock.now)).toBeGreaterThan(250);
    tick(
      h,
      [
        [ws, 94],
        [ws, 94],
        [ws, 94],
        [ws, 94],
        [ws, 94],
      ],
      1
    );
    tick(h, [[ws, 94]], 2);
    expect(liveOf(h.state)).toBe(dc);
    tick(h, [[ws, 94]], 1);
    expect(liveOf(h.state)).toBe(ws);
  });

  test('a second qualifying candidate does not reset the first one', () => {
    const h = harness();
    h.clock.now -= PATH_LIVE_DWELL_MS;
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.clock.now += PATH_LIVE_DWELL_MS;
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    seedScore(dc, 250, h.clock.now, 12);
    let flip = false;
    for (let i = 0; i < 6; i += 1) {
      flip = !flip;
      tick(
        h,
        [
          [dc, 250],
          [ws, flip ? 98 : 101],
          [relay, flip ? 101 : 98],
        ],
        1
      );
    }
    expect([ws, relay]).toContain(liveOf(h.state) as LivePeer);
    expect(dc.role).toBe('standby');
  });

  test('an unhealthy live fails over immediately, without streak or dwell', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    seedScore(relay, 120, h.clock.now);
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
    expect(dc.role).toBe('standby');
  });

  test('a single missed pong does not fail over', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(dc);
  });

  test('an unhealthy live stays when nothing else is eligible', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(dc);
  });

  test('a refused live (legacy pending-measure) is skipped for 20 s', () => {
    const h = harness();
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    ws.refusedUntil = h.clock.now + PATH_REFUSED_MS;
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
  });

  test('switching never retires or closes the previous live', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    dc.rtt.beginSlot();
    h.selector.evaluate(PEER);
    expect(h.retired).toEqual([]);
    expect(dc.finishRetired).toBe(false);
  });

  test('mode relay: only relay is eligible and direct paths close once relay is live', () => {
    const h = harness({ mode: 'relay' });
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
    expect(h.relayClosed).toEqual([dc]);
  });

  test('mode direct: relay is only a fallback while no direct path is open', () => {
    const h = harness({ mode: 'direct' });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    expect(liveOf(h.state)).toBe(relay);
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(ws);
  });

  test('mode change re-evaluates every peer', () => {
    const h = harness();
    addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    h.mode.set('relay');
    expect(liveOf(h.state)).toBe(relay);
  });

  test('LAN-class live: the lifecycle owner retires standbys', () => {
    const h = harness();
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    seedScore(ws, 3, h.clock.now);
    h.selector.evaluate(PEER);
    expect(h.selector.isLanClass(PEER)).toBe(true);
    expect(h.retired.map((r) => r.path)).toEqual([relay]);
  });

  test('LAN-class live: the non-owner keeps standbys', () => {
    const h = harness({ selfId: 'ff'.repeat(16) });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    seedScore(ws, 3, h.clock.now);
    h.selector.evaluate(PEER);
    expect(h.retired).toEqual([]);
  });

  test('live loss picks the best standby and reports live-lost', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    seedScore(ws, 110, h.clock.now);
    seedScore(relay, 101, h.clock.now);
    detachOpenPath(h.state, dc);
    h.selector.evaluate(PEER, dc);
    expect(liveOf(h.state)).toBe(relay);
    expect(h.changes.at(-1)).toBe(relay);
  });

  test('unmeasured live (A16): a later direct path takes over by rank after its first pong', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    relay.rtt.record(101, h.clock.now);
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
    dc.rtt.record(99, h.clock.now);
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(dc);
    expect(h.reasons.at(-1)).toBe('initial');
  });

  test('unmeasured live (A16): a sampled relay is not pre-empted by an unsampled dc', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    relay.rtt.record(100, h.clock.now);
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
    dc.rtt.record(180, h.clock.now);
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
    expect(h.changes).toEqual([]);
  });

  test('unmeasured live (A16): dc104/ws100/relay96 settles once and never ping-pongs', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    dc.rtt.record(104, h.clock.now);
    ws.rtt.record(100, h.clock.now);
    relay.rtt.record(96, h.clock.now);
    for (let i = 0; i < 10; i += 1) {
      h.clock.now += 1;
      h.selector.evaluate(PEER);
    }
    expect(liveOf(h.state)).toBe(ws);
    expect(h.changes).toEqual([ws]);
    expect(h.reasons).toEqual(['initial']);
  });

  test('unmeasured live (A16): a candidate faster by the margin wins on provisional samples', () => {
    const h = harness();
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(dc);
    dc.rtt.record(250, h.clock.now);
    relay.rtt.record(101, h.clock.now);
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
    expect(h.reasons.at(-1)).toBe('initial');
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
  });

  test('unmeasured live of a legacy peer (no multi-path) is not replaced', () => {
    const h = harness({ multiPath: false });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
  });

  test('mode direct: an unhealthy direct live fails over to a healthy relay standby', () => {
    const h = harness({ mode: 'direct' });
    const ws = addTestPath(h.state, { transport: 'ws-secure', at: h.clock.now });
    const relay = addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    expect(liveOf(h.state)).toBe(ws);
    ws.rtt.beginSlot();
    ws.rtt.beginSlot();
    ws.rtt.beginSlot();
    h.selector.evaluate(PEER);
    expect(liveOf(h.state)).toBe(relay);
  });

  test('live loss with nothing left reports the peer offline once', () => {
    const h = harness();
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    detachOpenPath(h.state, dc);
    h.selector.evaluate(PEER, dc);
    expect(liveOf(h.state)).toBeUndefined();
    expect(h.changes).toEqual([null]);
    expect(h.reasons).toEqual(['live-lost']);
  });

  test('an untrusted peer gets no new live', () => {
    const h = harness({ trusted: false });
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    addTestPath(h.state, { transport: 'relay', at: h.clock.now });
    detachOpenPath(h.state, dc);
    h.selector.evaluate(PEER, dc);
    expect(liveOf(h.state)).toBeUndefined();
    expect(h.changes).toEqual([]);
  });

  test('mode relay with a direct live: ensureLiveForMode dials relay and switches to it', async () => {
    let relay: LivePeer | null = null;
    const h = harness({
      mode: 'relay',
      dialRelay: (state) => {
        relay = addTestPath(state, { transport: 'relay', at: 100_000 });
        return relay;
      },
    });
    h.mode.set('auto');
    const dc = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    h.mode.set('relay');
    expect(liveOf(h.state)).toBe(dc);
    const session = await h.selector.ensureLiveForMode(dc);
    expect(relay).not.toBeNull();
    expect(session).toBe((relay as unknown as LivePeer).session);
    expect(liveOf(h.state)).toBe(relay as unknown as LivePeer);
    expect(h.reasons.at(-1)).toBe('mode');
    expect(h.relayClosed).toEqual([dc]);
    h.mode.set('auto');
    expect(liveOf(h.state)).toBe(relay as unknown as LivePeer);
  });
});
