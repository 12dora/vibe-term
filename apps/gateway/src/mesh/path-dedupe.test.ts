import { describe, expect, test } from 'bun:test';
import { duplicateLoser } from './path-dedupe';
import { PATH_DEDUPE_MEASURE_MS } from './path-policy';
import { PathSelector } from './path-selector';
import {
  PEER,
  SELF,
  addTestPath,
  modeHolder,
  pathTestState,
  seedScore,
} from './path-test-fixtures';
import { detachOpenPath, openPathsOf } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';

describe('duplicateLoser', () => {
  test('both measured: the newer path must beat the older by the margin', () => {
    const state = pathTestState({ now: 0 });
    const older = addTestPath(state, { transport: 'dc', at: 0 });
    const newer = addTestPath(state, { transport: 'dc', at: 10_000 });
    seedScore(older, 140, 30_000);
    seedScore(newer, 137, 30_000);
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 30_000)).toBe(newer);
    seedScore(newer, 90, 30_000, 12);
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 30_000)).toBe(older);
  });

  test('both unmeasured: keeps the session the owner dialed (simultaneous dial)', () => {
    const state = pathTestState({ now: 0 });
    const theirs = addTestPath(state, { transport: 'ws-secure', at: 0, initiatedBy: PEER });
    const ours = addTestPath(state, { transport: 'ws-secure', at: 10, initiatedBy: SELF });
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 20)).toBe(theirs);
    expect(ours.finishRetired).toBe(false);
  });

  test('both unmeasured and dialed by the same side: waits for a score', () => {
    const state = pathTestState({ now: 0 });
    addTestPath(state, { transport: 'dc', at: 0, initiatedBy: SELF });
    const newer = addTestPath(state, { transport: 'dc', at: 1_000, initiatedBy: SELF });
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 2_000)).toBeNull();
    const late = 1_000 + PATH_DEDUPE_MEASURE_MS;
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, late)).toBe(newer);
  });

  test('older measured, newer not yet: waits, then retires the newer after the deadline', () => {
    const state = pathTestState({ now: 0 });
    const older = addTestPath(state, { transport: 'dc', at: 0 });
    const newer = addTestPath(state, { transport: 'dc', at: 50_000 });
    seedScore(older, 140, 50_000);
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 55_000)).toBeNull();
    const late = 50_000 + PATH_DEDUPE_MEASURE_MS;
    seedScore(older, 140, late);
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, late)).toBe(newer);
  });

  test('older momentarily unmeasured: kept until it is unhealthy or measuring times out', () => {
    const state = pathTestState({ now: 0 });
    const older = addTestPath(state, { transport: 'dc', at: 0 });
    const newer = addTestPath(state, { transport: 'dc', at: 10_000 });
    seedScore(newer, 300, 30_000);
    older.rtt.record(20, 30_000);
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 30_000)).toBeNull();
    older.rtt.beginSlot();
    older.rtt.beginSlot();
    older.rtt.beginSlot();
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 30_000)).toBe(older);
    expect(newer.finishRetired).toBe(false);
  });

  test('different transports are never duplicates', () => {
    const state = pathTestState({ now: 0 });
    addTestPath(state, { transport: 'dc', at: 0 });
    addTestPath(state, { transport: 'ws-secure', at: 0 });
    addTestPath(state, { transport: 'relay', at: 0 });
    expect(duplicateLoser(openPathsOf(state, PEER), SELF, 0)).toBeNull();
  });
});

describe('lifecycle owner dedupe through the selector', () => {
  function harness(selfId: string) {
    const clock = { now: 100_000 };
    const state = pathTestState(clock, selfId);
    const retired: LivePeer[] = [];
    const reasons: string[] = [];
    // 与生产的 retirePeer 一样：退役的若是 live，立即按统一规则改选。
    const selector: PathSelector = new PathSelector({
      state,
      mode: modeHolder('auto'),
      onLiveChanged: (_peer, _next, _prev, reason) => reasons.push(reason),
      retire: (path) => {
        const role = detachOpenPath(state, path);
        path.retiring = true;
        retired.push(path);
        if (role === 'live') selector.evaluate(PEER, path);
      },
      closeForRelayMode: () => undefined,
      ensurePaths: () => undefined,
      dialRelay: async () => null,
      multiPath: () => true,
    });
    return { clock, state, selector, retired, reasons };
  }

  test('owner moves live to the better duplicate before retiring the old one', () => {
    const h = harness(SELF);
    const older = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const newer = addTestPath(h.state, { transport: 'dc', at: h.clock.now + 1 });
    h.clock.now += 20_000;
    seedScore(older, 250, h.clock.now);
    seedScore(newer, 140, h.clock.now);
    h.selector.evaluate(PEER);
    expect(h.state.live.get(PEER)).toBe(newer);
    expect(h.retired).toEqual([older]);
    expect(h.reasons).toEqual(['dedupe']);
  });

  test('the non-owner never retires a healthy duplicate', () => {
    const h = harness('ff'.repeat(16));
    const older = addTestPath(h.state, { transport: 'dc', at: h.clock.now });
    const newer = addTestPath(h.state, { transport: 'dc', at: h.clock.now + 1 });
    h.clock.now += 20_000;
    seedScore(older, 250, h.clock.now);
    seedScore(newer, 140, h.clock.now);
    h.selector.evaluate(PEER);
    expect(h.retired).toEqual([]);
  });
});
