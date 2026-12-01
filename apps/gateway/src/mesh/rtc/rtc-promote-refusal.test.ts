import { describe, expect, test } from 'bun:test';
import { RtcDialBreaker } from './rtc-dial-breaker';
import { dcOfferDeclineCtl, readDcOfferDeclineDetail } from './rtc-offer-decline';

const PEER = 'bb'.repeat(16);
const HALF_HOUR = 30 * 60 * 1000;

describe('promote-cooling decline is scoped to the live transport', () => {
  test('decline 带 scope=promote，旧解码字段不变', () => {
    const promote = dcOfferDeclineCtl({
      rtcSession: 's',
      to: PEER,
      reason: 'cooling',
      retryAfterMs: 60_000,
      promote: true,
    });
    expect(readDcOfferDeclineDetail(promote.sdp)).toEqual({
      reason: 'cooling',
      until: null,
      retryAfterMs: 60_000,
      epoch: null,
      promote: true,
    });
    const plain = dcOfferDeclineCtl({ rtcSession: 's', to: PEER, reason: 'cooling' });
    expect(readDcOfferDeclineDetail(plain.sdp)?.promote).toBeUndefined();
  });

  test('live 换了：只来自晋升退避的冷却被撤掉，可以再拨 DC', () => {
    const now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    breaker.noteRemoteRefusal(PEER, now + HALF_HOUR, now, { promote: true });
    expect(breaker.shouldTry(PEER).allow).toBe(false);
    expect(breaker.clearPromoteRefusal(PEER)).toBe(true);
    expect(breaker.shouldTry(PEER).allow).toBe(true);
    expect(breaker.clearPromoteRefusal(PEER)).toBe(false);
  });

  test('普通 decline 的冷却不受 live 变化影响', () => {
    const now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    breaker.noteRemoteRefusal(PEER, now + 60_000, now);
    expect(breaker.clearPromoteRefusal(PEER)).toBe(false);
    expect(breaker.shouldTry(PEER).allow).toBe(false);
  });

  test('先有普通 decline 再来晋升 decline：不当作可撤的冷却', () => {
    const now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    breaker.noteRemoteRefusal(PEER, now + 60_000, now);
    breaker.noteRemoteRefusal(PEER, now + HALF_HOUR, now, { promote: true });
    expect(breaker.clearPromoteRefusal(PEER)).toBe(false);
    expect(breaker.shouldTry(PEER).allow).toBe(false);
  });

  test('撤掉晋升冷却时保留之前已有的熔断冷却终点', () => {
    let now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now, breakerMs: 30_000, failLimit: 1 });
    breaker.noteFailure(PEER, 'timeout', 'a1');
    const failureUntil = breaker.shouldTry(PEER).until;
    expect(failureUntil).not.toBeNull();
    breaker.noteRemoteRefusal(PEER, now + HALF_HOUR, now, { promote: true });
    expect(breaker.clearPromoteRefusal(PEER)).toBe(true);
    expect(breaker.shouldTry(PEER).until).toBe(failureUntil);
    now = (failureUntil ?? 0) + 1;
    expect(breaker.shouldTry(PEER).allow).toBe(true);
  });

  test('晋升冷却过期后又进 unstable-dc：live 变化不清掉 unstable 冷却', () => {
    let now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    breaker.noteRemoteRefusal(PEER, now + 60_000, now, { promote: true });
    now += 61_000;
    breaker.noteUnstable(PEER, 120_000, now);
    expect(breaker.clearPromoteRefusal(PEER)).toBe(false);
    expect(breaker.shouldTry(PEER).allow).toBe(false);
  });

  test('reset 后不再按旧标记恢复冷却', () => {
    const now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    breaker.noteRemoteRefusal(PEER, now + HALF_HOUR, now, { promote: true });
    breaker.reset(PEER);
    breaker.noteRemoteRefusal(PEER, now + 60_000, now);
    expect(breaker.clearPromoteRefusal(PEER)).toBe(false);
    expect(breaker.shouldTry(PEER).allow).toBe(false);
  });

  test('上行切换衰减保留晋升冷却：落回中继时仍可撤，且不恢复衰减前的熔断冷却', () => {
    const now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now, breakerMs: 30_000, failLimit: 1 });
    breaker.noteFailure(PEER, 'timeout', 'a1');
    breaker.noteRemoteRefusal(PEER, now + HALF_HOUR, now, { promote: true });
    breaker.rearmDisabled(PEER, 'uplink-url-changed');
    expect(breaker.shouldTry(PEER).allow).toBe(false);
    expect(breaker.clearPromoteRefusal(PEER)).toBe(true);
    expect(breaker.shouldTry(PEER).allow).toBe(true);
  });
});
