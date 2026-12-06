import { describe, expect, test } from 'bun:test';
import {
  PATH_LAN_CLASS_ENTER_MS,
  PATH_LAN_CLASS_EXIT_MS,
  candidateBeatsLive,
  comparePathsForInstall,
  lifecycleOwner,
  nextLanClass,
  pathDialBackoffMs,
  pathSwitchMarginMs,
  transportEligibleForMode,
  transportsToMaintain,
} from './path-policy';

describe('path policy', () => {
  test('margin is max(5 ms, 5 %) of the live score', () => {
    expect(pathSwitchMarginMs(40)).toBe(5);
    expect(pathSwitchMarginMs(200)).toBe(10);
  });

  test('ws 94 beats relay 101 but not 98', () => {
    expect(candidateBeatsLive(94, 101)).toBe(true);
    expect(candidateBeatsLive(94, 98)).toBe(false);
  });

  test('unmeasured paths never win an evaluation', () => {
    expect(candidateBeatsLive(null, 300)).toBe(false);
    expect(candidateBeatsLive(10, null)).toBe(false);
  });

  test('install order: measured by score, unmeasured last, rank only breaks ties', () => {
    const rows = [
      { transport: 'dc' as const, score: null },
      { transport: 'relay' as const, score: 101 },
      { transport: 'ws-secure' as const, score: 94 },
    ];
    expect([...rows].sort(comparePathsForInstall).map((r) => r.transport)).toEqual([
      'ws-secure',
      'relay',
      'dc',
    ]);
    const unmeasured = [
      { transport: 'relay' as const, score: null },
      { transport: 'ws-secure' as const, score: null },
      { transport: 'dc' as const, score: null },
    ];
    expect([...unmeasured].sort(comparePathsForInstall).map((r) => r.transport)).toEqual([
      'dc',
      'ws-secure',
      'relay',
    ]);
    const tie = [
      { transport: 'relay' as const, score: 90 },
      { transport: 'dc' as const, score: 90 },
    ];
    expect([...tie].sort(comparePathsForInstall)[0]?.transport).toBe('dc');
  });

  test('modes act as eligibility', () => {
    expect(transportEligibleForMode('auto', 'relay', true)).toBe(true);
    expect(transportEligibleForMode('direct', 'relay', true)).toBe(false);
    expect(transportEligibleForMode('direct', 'relay', false)).toBe(true);
    expect(transportEligibleForMode('relay', 'dc', true)).toBe(false);
    expect(transportEligibleForMode('relay', 'relay', true)).toBe(true);
    expect(transportsToMaintain('relay', true)).toEqual(['relay']);
    expect(transportsToMaintain('direct', true)).toEqual(['dc', 'ws-secure']);
    expect(transportsToMaintain('auto', true)).toEqual(['dc', 'ws-secure', 'relay']);
  });

  test('LAN class has hysteresis between 15 and 25 ms', () => {
    expect(nextLanClass(false, PATH_LAN_CLASS_ENTER_MS - 1)).toBe(true);
    expect(nextLanClass(false, 20)).toBe(false);
    expect(nextLanClass(true, 20)).toBe(true);
    expect(nextLanClass(true, PATH_LAN_CLASS_EXIT_MS + 1)).toBe(false);
    expect(nextLanClass(true, null)).toBe(true);
  });

  test('dial backoff doubles from 10 s and caps at 5 min', () => {
    expect(pathDialBackoffMs(0)).toBe(0);
    expect(pathDialBackoffMs(1)).toBe(10_000);
    expect(pathDialBackoffMs(2)).toBe(20_000);
    expect(pathDialBackoffMs(30)).toBe(5 * 60 * 1000);
  });

  test('lifecycle owner is the smaller node id, case-insensitive', () => {
    expect(lifecycleOwner('26B5', '6b07')).toBe(true);
    expect(lifecycleOwner('6b07', '26b5')).toBe(false);
  });
});
