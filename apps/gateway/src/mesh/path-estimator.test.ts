import { describe, expect, test } from 'bun:test';
import { PathBestScores, PathRtt } from './path-estimator';
import { PATH_RTT_MAX_SAMPLES, PATH_RTT_WINDOW_MS } from './path-policy';

describe('PathRtt', () => {
  test('score is null until three samples, then the median', () => {
    const rtt = new PathRtt();
    rtt.record(100, 0);
    rtt.record(300, 5_000);
    expect(rtt.score(5_000)).toBeNull();
    rtt.record(120, 10_000);
    expect(rtt.score(10_000)).toBe(120);
    rtt.record(110, 15_000);
    expect(rtt.score(15_000)).toBe(115);
  });

  test('a single spike does not move the median', () => {
    const rtt = new PathRtt();
    for (const [i, ms] of [94, 95, 1_500, 96, 94].entries()) rtt.record(ms, i * 5_000);
    expect(rtt.score(20_000)).toBe(95);
  });

  test('samples older than the 60 s window are dropped', () => {
    const rtt = new PathRtt();
    rtt.record(500, 0);
    rtt.record(500, 1_000);
    rtt.record(500, 2_000);
    rtt.record(90, PATH_RTT_WINDOW_MS + 500);
    rtt.record(90, PATH_RTT_WINDOW_MS + 1_500);
    rtt.record(90, PATH_RTT_WINDOW_MS + 2_500);
    expect(rtt.score(PATH_RTT_WINDOW_MS + 2_500)).toBe(90);
    expect(rtt.sampleCount(PATH_RTT_WINDOW_MS + 2_500)).toBe(3);
  });

  test('keeps at most twelve samples', () => {
    const rtt = new PathRtt();
    for (let i = 0; i < PATH_RTT_MAX_SAMPLES + 5; i += 1) rtt.record(100 + i, i * 1_000);
    expect(rtt.sampleCount(20_000)).toBe(PATH_RTT_MAX_SAMPLES);
  });

  test('a missed pong is a sent ping without a pong before the next slot', () => {
    const rtt = new PathRtt();
    expect(rtt.beginSlot()).toBe(false);
    expect(rtt.unhealthy()).toBe(false);
    expect(rtt.beginSlot()).toBe(true);
    expect(rtt.missedSlots()).toBe(1);
    expect(rtt.unhealthy()).toBe(false);
  });

  test('two consecutive missed pongs make the path unhealthy; a pong clears it', () => {
    const rtt = new PathRtt();
    rtt.beginSlot();
    rtt.beginSlot();
    rtt.beginSlot();
    expect(rtt.unhealthy()).toBe(true);
    rtt.record(80, 0);
    expect(rtt.unhealthy()).toBe(false);
    expect(rtt.beginSlot()).toBe(false);
  });
});

describe('PathRtt ping slots with echoed sentAt', () => {
  test('a late pong of the previous slot records a sample but does not clear the new slot', () => {
    const rtt = new PathRtt();
    rtt.beginSlot(1_000);
    expect(rtt.beginSlot(6_000)).toBe(true);
    rtt.record(5_100, 6_100, 1_000);
    expect(rtt.sampleCount(6_100)).toBe(1);
    expect(rtt.beginSlot(11_000)).toBe(true);
    expect(rtt.unhealthy()).toBe(true);
  });

  test('the pong of the current slot clears the miss streak', () => {
    const rtt = new PathRtt();
    rtt.beginSlot(1_000);
    rtt.beginSlot(6_000);
    rtt.record(40, 6_040, 6_000);
    expect(rtt.beginSlot(11_000)).toBe(false);
    expect(rtt.unhealthy()).toBe(false);
  });

  test('provisional score is the median of fewer than three samples', () => {
    const rtt = new PathRtt();
    expect(rtt.provisionalScore(0)).toBeNull();
    rtt.record(100, 0);
    rtt.record(300, 5_000);
    expect(rtt.score(5_000)).toBeNull();
    expect(rtt.provisionalScore(5_000)).toBe(200);
  });
});

describe('PathBestScores', () => {
  test('keeps the lowest score per transport inside the window', () => {
    const best = new PathBestScores(60_000);
    best.note('p', 'dc', 140, 0);
    best.note('p', 'dc', 100, 1_000);
    best.note('p', 'dc', 250, 2_000);
    best.note('p', 'ws-secure', 94, 2_000);
    expect(best.best('p', 'dc', 3_000)).toBe(100);
    expect(best.best('p', 'ws-secure', 3_000)).toBe(94);
    expect(best.best('p', 'relay', 3_000)).toBeNull();
  });

  test('an expired best is replaced by the next score', () => {
    const best = new PathBestScores(60_000);
    best.note('p', 'dc', 100, 0);
    expect(best.best('p', 'dc', 70_000)).toBeNull();
    best.note('p', 'dc', 180, 70_000);
    expect(best.best('p', 'dc', 70_000)).toBe(180);
  });
});
