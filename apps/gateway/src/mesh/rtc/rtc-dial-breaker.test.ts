import { afterEach, describe, expect, test } from 'bun:test';
import { createInMemoryLinkPair } from '@vibeterm/shared/link';
import { createMigratedAuthDb } from '../../auth/test-db';
import { UserStore } from '../../auth/user-store';
import { encodeJsonBytes } from '../ctl';
import { settleAbandonedDcDial } from '../peer-dial-race';
import { PeerManager } from '../peer-manager';
import { dummyUplink, echoQuiesceCaps } from '../peer-test-fixtures';
import { seedNodeIdentity, seedUser, waitUntil } from '../test-support';
import {
  ANSWERER_COOLDOWN_MS,
  ANSWERER_TIMEOUT_LIMIT,
  DC_REARM_SOURCES,
  RTC_ANSWER_REFUSE_LEVEL,
  RTC_DIAL_BREAKER_BASE_MS_DEFAULT,
  RTC_DIAL_BREAKER_FAILS,
  RTC_DIAL_BREAKER_HEALTHY_MS,
  RTC_DIAL_BREAKER_MAX_MS,
  RTC_DIAL_DISABLE_AFTER_DEFAULT,
  RTC_DIAL_FORCE_PROBE_MS,
  RtcDialBreaker,
  classifyRtcDialFailure,
  createGatewayRtcDialBreaker,
  isIntentionalDcLoss,
} from './rtc-dial-breaker';
import { RTC_FORCE_PROBE_INBOUND_GRACE_MS } from './rtc-force-probe';
import type { RtcPeerManager } from './rtc-peer-manager';

describe('RtcDialBreaker', () => {
  test('trips after 3 consecutive failures with 30s → 60s exponential cooldown', () => {
    const trips: Array<{
      peer: string;
      fails: number;
      level: number;
      cooldownMs: number;
      until: number;
    }> = [];
    let now = 1_000;
    const breaker = new RtcDialBreaker({
      now: () => now,
      breakerMs: 30_000,
      onTrip: (event) => trips.push(event),
    });
    const peer = 'ec42f3';
    expect(breaker.noteFailure(peer, 'timeout', 'a1')).toEqual({
      counted: true,
      opened: false,
      open: false,
    });
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(breaker.noteFailure(peer, 'ice', 'a2')).toEqual({
      counted: true,
      opened: false,
      open: false,
    });
    const opened = breaker.noteFailure(peer, 'channel-closed', 'a3');
    expect(opened).toEqual({
      counted: true,
      opened: true,
      open: true,
      until: 1_000 + 30_000,
    });
    expect(breaker.shouldTry(peer)).toMatchObject({
      allow: false,
      cooling: true,
      until: 1_000 + 30_000,
      failures: 3,
      level: 1,
    });
    expect(trips).toEqual([
      { peer, fails: 3, level: 0, cooldownMs: 30_000, until: 1_000 + 30_000 },
    ]);
    expect(breaker.noteFailure(peer, 'timeout', 'a4')).toEqual({
      counted: true,
      opened: false,
      open: true,
      until: 1_000 + 30_000,
    });
    expect(trips).toHaveLength(1);

    now = 1_000 + 30_000;
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(breaker.shouldTry(peer).cooling).toBe(false);
    expect(breaker.shouldTry(peer).level).toBe(1);

    const second = breaker.noteFailure(peer, 'timeout', 'a5');
    expect(second.opened).toBe(true);
    expect(second.until).toBe(now + 60_000);
    expect(trips).toHaveLength(2);
    expect(trips[1]).toMatchObject({ level: 1, cooldownMs: 60_000, fails: 5 });
  });

  test('dedupes noteFailure by attempt id and forceProbe allows one cooling attempt', () => {
    const now = 0;
    const breaker = new RtcDialBreaker({ now: () => now, breakerMs: 30_000 });
    const peer = 'hub-a';
    for (let i = 0; i < RTC_DIAL_BREAKER_FAILS; i += 1) {
      breaker.noteFailure(peer, 'timeout', `t${i}`);
    }
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.noteFailure(peer, 'timeout', 't2').counted).toBe(false);
    breaker.forceProbe(peer);
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(breaker.shouldTry(peer).cooling).toBe(true);
    breaker.beginAttempt(peer, 'probe-1');
    expect(breaker.shouldTry(peer).allow).toBe(false);
    breaker.noteFailure(peer, 'ice', 'probe-1');
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.snapshot(peer).failures).toBe(RTC_DIAL_BREAKER_FAILS + 1);
  });

  test('beginAttempt and noteFailure are idempotent per peer+attemptId', () => {
    const breaker = new RtcDialBreaker({ now: () => 0 });
    const peer = 'p';
    breaker.beginAttempt(peer, 'dc:1');
    breaker.beginAttempt(peer, 'dc:1');
    expect(breaker.noteFailure(peer, 'timeout', 'dc:1').counted).toBe(true);
    expect(breaker.noteFailure(peer, 'timeout', 'dc:1').counted).toBe(false);
    expect(breaker.snapshot(peer).failures).toBe(1);
  });

  test('settleAbandonedDcDial cannot double-charge the same attempt', async () => {
    const breaker = new RtcDialBreaker({ now: () => 0 });
    const peer = 'p';
    breaker.beginAttempt(peer, 'dc:1');
    const note = (reason: string) => {
      breaker.noteFailure(peer, classifyRtcDialFailure(reason), 'dc:1');
    };
    const failed = Promise.reject(new Error('timeout'));
    failed.catch(() => undefined);
    await settleAbandonedDcDial(failed, note);
    await settleAbandonedDcDial(failed, note);
    expect(breaker.noteFailure(peer, 'timeout', 'dc:1').counted).toBe(false);
    expect(breaker.snapshot(peer).failures).toBe(1);

    breaker.beginAttempt(peer, 'dc:2');
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const aborted = Promise.reject(abort);
    aborted.catch(() => undefined);
    await settleAbandonedDcDial(aborted, (reason) => {
      breaker.noteFailure(peer, classifyRtcDialFailure(reason), 'dc:2');
    });
    expect(breaker.snapshot(peer).failures).toBe(1);
  });

  test('short-lived channel is a failure; healthy ≥ 60s resets level once', () => {
    const resets: number[] = [];
    let now = 10;
    const breaker = new RtcDialBreaker({
      now: () => now,
      breakerMs: 30_000,
      onReset: (event) => resets.push(event.healthyMs),
    });
    const peer = 'p';
    breaker.noteFailure(peer, 'timeout', '1');
    breaker.noteFailure(peer, 'timeout', '2');
    breaker.noteChannelEstablished(peer, '3');
    now = 10 + RTC_DIAL_BREAKER_HEALTHY_MS - 1;
    expect(breaker.noteHealthy(peer)).toBe(false);
    breaker.noteFailure(peer, 'liveness-timeout', '3');
    expect(breaker.shouldTry(peer).failures).toBe(3);
    expect(breaker.shouldTry(peer).cooling).toBe(true);
    expect(resets).toEqual([]);

    now = breaker.shouldTry(peer).until ?? now;
    expect(breaker.shouldTry(peer).allow).toBe(true);
    breaker.noteChannelEstablished(peer, '4');
    now += RTC_DIAL_BREAKER_HEALTHY_MS;
    expect(breaker.noteHealthy(peer)).toBe(true);
    expect(breaker.shouldTry(peer)).toMatchObject({
      allow: true,
      cooling: false,
      failures: 0,
      level: 0,
    });
    expect(resets).toEqual([RTC_DIAL_BREAKER_HEALTHY_MS]);
    expect(breaker.noteHealthy(peer)).toBe(false);
  });

  test('decay rearm clears cooling without wiping failures', () => {
    const now = 10;
    const breaker = new RtcDialBreaker({ now: () => now, breakerMs: 60_000 });
    const peer = 'hub-a';
    for (let i = 0; i < RTC_DIAL_BREAKER_FAILS; i += 1) breaker.noteFailure(peer, 'x', `f${i}`);
    const before = breaker.snapshot(peer).failures;
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.rearmDisabled(peer, 'uplink-url-changed')).toBe(true);
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(breaker.snapshot(peer).failures).toBe(before);
  });

  test('cooldown is capped at 30 min and skip is per-peer', () => {
    const breaker = new RtcDialBreaker({ now: () => 0, breakerMs: 30_000 });
    for (let i = 0; i < 20; i += 1) breaker.noteFailure('a', 'timeout', `a${i}`);
    const until = breaker.shouldTry('a').until ?? 0;
    expect(until).toBeLessThanOrEqual(RTC_DIAL_BREAKER_MAX_MS);
    expect(breaker.shouldTry('b').allow).toBe(true);
  });

  test('classifies close reasons and ignores intentional drops', () => {
    expect(classifyRtcDialFailure('datachannel open timeout')).toBe('timeout');
    expect(classifyRtcDialFailure('ice failed')).toBe('ice');
    expect(classifyRtcDialFailure('liveness-timeout')).toBe('liveness-timeout');
    expect(classifyRtcDialFailure('missed-pong')).toBe('missed-pong');
    expect(classifyRtcDialFailure('channel-closed')).toBe('channel-closed');
    expect(classifyRtcDialFailure('fragment-protocol')).toBe('protocol');
    expect(
      classifyRtcDialFailure('Unexpected remote answer description in signaling state stable')
    ).toBe('signaling-state');
    expect(classifyRtcDialFailure('signal dropped: duplicate answer')).toBe('signal-dropped');
    expect(isIntentionalDcLoss('stopped')).toBe(true);
    expect(isIntentionalDcLoss('revoked')).toBe(true);
    expect(isIntentionalDcLoss('idle')).toBe(true);
    expect(isIntentionalDcLoss('replaced')).toBe(true);
    expect(isIntentionalDcLoss('superseded')).toBe(true);
    expect(isIntentionalDcLoss('dc-declined')).toBe(true);
    expect(isIntentionalDcLoss('liveness-timeout')).toBe(false);
    expect(RTC_DIAL_BREAKER_BASE_MS_DEFAULT).toBe(30_000);
    expect(RTC_DIAL_DISABLE_AFTER_DEFAULT).toBe(10);
    expect(RTC_DIAL_FORCE_PROBE_MS).toBe(600_000);
  });

  test('peer-initiated timeout is uncounted only when no remote SDP was applied', () => {
    const trips: Array<{ level: number }> = [];
    const breaker = new RtcDialBreaker({
      now: () => 1_000,
      breakerMs: 30_000,
      onTrip: (event) => trips.push({ level: event.level }),
    });
    const peer = 'answerer';
    const noRemote = breaker.noteFailure(peer, 'timeout', 'no-sdp', undefined, {
      peerInitiated: true,
      stage: 'no-remote-sdp',
      remoteSdpApplied: false,
    });
    expect(noRemote.counted).toBe(false);
    expect(noRemote.opened).toBe(false);
    expect(breaker.shouldTry(peer)).toMatchObject({
      allow: true,
      cooling: false,
      failures: 0,
      level: 0,
    });
    expect(breaker.snapshot(peer).lastFailureKind).toBe('timeout');
    expect(trips).toEqual([]);

    const dtls = breaker.noteFailure(peer, 'timeout', 'dtls', undefined, {
      peerInitiated: true,
      stage: 'dtls',
      remoteSdpApplied: true,
    });
    expect(dtls.counted).toBe(false);
    const handshake = breaker.noteFailure(peer, 'timeout', 'handshake', undefined, {
      peerInitiated: true,
      stage: 'handshake',
      remoteSdpApplied: true,
    });
    expect(handshake.counted).toBe(false);
    expect(breaker.shouldTry(peer).failures).toBe(0);
    expect(breaker.shouldTry(peer).cooling).toBe(false);

    const third = breaker.noteFailure(peer, 'timeout', 'handshake-2', undefined, {
      peerInitiated: true,
      stage: 'handshake',
      remoteSdpApplied: true,
    });
    expect(third.counted).toBe(false);
    expect(third.opened).toBe(false);
    expect(breaker.shouldTry(peer).cooling).toBe(false);
    expect(trips).toHaveLength(0);
  });

  test('peer-initiated timeouts trip answerer backoff without opening the offerer breaker', () => {
    let now = 5_000;
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    const breaker = new RtcDialBreaker({ now: () => now, breakerMs: 30_000 });
    const peer = 'ec42f364';
    try {
      for (let i = 0; i < ANSWERER_TIMEOUT_LIMIT - 1; i += 1) {
        const result = breaker.noteFailure(peer, 'datachannel open timeout', `a${i}`, undefined, {
          peerInitiated: true,
          stage: 'checking',
          remoteSdpApplied: true,
        });
        expect(result.counted).toBe(false);
        expect(breaker.shouldAcceptAnswer(peer)).toBe(true);
      }
      const third = breaker.noteFailure(peer, 'datachannel open timeout', 'a2', undefined, {
        peerInitiated: true,
        stage: 'checking',
        remoteSdpApplied: true,
      });
      expect(third.counted).toBe(false);
      expect(breaker.shouldTry(peer).cooling).toBe(false);
      breaker.noteAnswerAccepted(peer);
      expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
      expect(breaker.shouldAcceptAnswer(peer, now, { respondsToOurRequest: true })).toBe(true);

      const uncounted = new RtcDialBreaker({ now: () => now });
      const other = 'dead-hub';
      for (let i = 0; i < ANSWERER_TIMEOUT_LIMIT; i += 1) {
        expect(
          uncounted.noteFailure(other, 'timeout', `n${i}`, undefined, {
            peerInitiated: true,
            stage: 'no-remote-sdp',
            remoteSdpApplied: false,
          }).counted
        ).toBe(false);
      }
      expect(uncounted.shouldTry(other)).toMatchObject({
        allow: true,
        cooling: false,
        failures: 0,
      });
      expect(uncounted.shouldAcceptAnswer(other)).toBe(true);
      uncounted.noteAnswerAccepted(other);
      expect(uncounted.shouldAcceptAnswer(other)).toBe(false);
      now += 30_000;
      expect(uncounted.shouldAcceptAnswer(other)).toBe(true);
      uncounted.noteChannelEstablished(other, 'ok');
      expect(uncounted.shouldAcceptAnswer(other)).toBe(true);
    } finally {
      console.log = orig;
    }
  });

  test('respondsToOurRequest 授权绕过 answerer backoff，未授权的 offer 仍挡', () => {
    const breaker = new RtcDialBreaker({ now: () => 0 });
    const peer = 'ec42f364';
    for (let i = 0; i < ANSWERER_TIMEOUT_LIMIT; i += 1) {
      breaker.noteFailure(peer, 'timeout', `n${i}`, undefined, {
        peerInitiated: true,
        stage: 'no-remote-sdp',
        remoteSdpApplied: false,
      });
    }
    breaker.noteAnswerAccepted(peer);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
    expect(breaker.shouldAcceptAnswer(peer, 0, { respondsToOurRequest: true })).toBe(true);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
  });

  test('a health tick that does not reset keeps the answer rate and the remote refusal', () => {
    const now = 1_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    const peer = 'p-health-tick';
    breaker.noteAnswerAccepted(peer);
    breaker.noteRemoteRefusal(peer, now + 60_000);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
    expect(breaker.noteHealthy(peer, now, { ageMs: 1_000, proven: true })).toBe(false);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
    expect(breaker.shouldTry(peer).until).toBe(now + 60_000);
  });

  test('a finished peer-initiated attempt clears the answer rate', () => {
    let now = 5_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    const peer = 'p';
    breaker.noteAnswerAccepted(peer);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
    breaker.noteFailure(peer, 'timeout', 'a1', undefined, {
      peerInitiated: true,
      stage: 'checking',
      remoteSdpApplied: true,
    });
    expect(breaker.shouldAcceptAnswer(peer)).toBe(true);
    now += 1;
    breaker.noteAnswerAccepted(peer);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
  });

  test('peer-initiated ice failures still count toward the trip', () => {
    const breaker = new RtcDialBreaker({ now: () => 0, breakerMs: 30_000 });
    const peer = 'p';
    expect(
      breaker.noteFailure(peer, 'ice failed', 'a1', undefined, { peerInitiated: true }).counted
    ).toBe(false);
    expect(
      breaker.noteFailure(peer, 'ice failed', 'a2', undefined, { peerInitiated: true }).counted
    ).toBe(false);
    const third = breaker.noteFailure(peer, 'ice failed', 'a3', undefined, { peerInitiated: true });
    expect(third.counted).toBe(false);
    expect(third.opened).toBe(false);
    expect(breaker.shouldTry(peer).cooling).toBe(false);
  });

  test('does not count local signaling-state failures', () => {
    const breaker = new RtcDialBreaker({ now: () => 0, disableAfter: 1 });
    const peer = 'p';
    expect(
      breaker.noteFailure(
        peer,
        'Unexpected remote answer description in signaling state stable',
        'a1'
      )
    ).toEqual({ counted: false, opened: false, open: false });
    expect(breaker.noteFailure(peer, 'signal dropped', 'a2')).toEqual({
      counted: false,
      opened: false,
      open: false,
    });
    expect(breaker.snapshot(peer)).toMatchObject({ failures: 0, disabled: false });
  });

  test('enters disabled after N consecutive fully-failed rounds', () => {
    const disables: Array<{ peer: string; fails: number }> = [];
    const breaker = new RtcDialBreaker({
      now: () => 1,
      disableAfter: 4,
      failLimit: 10,
      onDisable: (event) => disables.push({ peer: event.peer, fails: event.fails }),
    });
    const peer = 'ec42f3';
    for (let i = 0; i < 3; i += 1) {
      breaker.noteFailure(peer, 'timeout', `f${i}`);
      expect(breaker.isDisabled(peer)).toBe(false);
      expect(breaker.shouldTry(peer).allow).toBe(true);
    }
    breaker.noteFailure(peer, 'timeout', 'f3');
    expect(breaker.isDisabled(peer)).toBe(true);
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: false, disabled: true, failures: 4 });
    expect(breaker.snapshot(peer).disabled).toBe(true);
    expect(disables).toEqual([{ peer, fails: 4 }]);
    expect(breaker.shouldTry('other').allow).toBe(true);
  });

  test('disabled stays off after cooldown until a wake source re-arms', () => {
    let now = 10;
    const rearms: string[] = [];
    const breaker = new RtcDialBreaker({
      now: () => now,
      breakerMs: 30_000,
      disableAfter: 3,
      onRearm: (event) => rearms.push(event.source),
    });
    const peer = 'hub-a';
    for (let i = 0; i < 3; i += 1) breaker.noteFailure(peer, 'timeout', `f${i}`);
    expect(breaker.isDisabled(peer)).toBe(true);
    now = 10 + 30_000;
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.shouldTry(peer).disabled).toBe(true);

    expect(breaker.rearmDisabled(peer, 'local-fingerprint')).toBe(true);
    expect(breaker.isDisabled(peer)).toBe(false);
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(breaker.shouldTry(peer).failures).toBe(0);
    expect(breaker.rearmDisabled(peer, 'peer-endpoint')).toBe(false);

    for (const source of DC_REARM_SOURCES) {
      for (let i = 0; i < 3; i += 1) breaker.noteFailure(peer, 'timeout', `${source}-${i}`);
      expect(breaker.isDisabled(peer)).toBe(true);
      expect(breaker.rearmDisabled(peer, source)).toBe(true);
      expect(breaker.isDisabled(peer)).toBe(false);
      expect(breaker.shouldTry(peer).allow).toBe(true);
      const full =
        source === 'manual' || source === 'local-fingerprint' || source === 'peer-endpoint';
      if (full) {
        expect(breaker.shouldTry(peer).failures).toBe(0);
        expect(breaker.snapshot(peer).level).toBe(0);
      } else {
        expect(breaker.shouldTry(peer).failures).toBeGreaterThan(0);
      }
    }
    expect(rearms).toEqual(['local-fingerprint', ...DC_REARM_SOURCES]);
  });

  test('forceProbe rearms a disabled peer', () => {
    const breaker = new RtcDialBreaker({ now: () => 0, disableAfter: 3, breakerMs: 30_000 });
    const peer = 'p';
    for (let i = 0; i < 3; i += 1) breaker.noteFailure(peer, 'x', `f${i}`);
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.isDisabled(peer)).toBe(true);
    breaker.forceProbe(peer);
    expect(breaker.isDisabled(peer)).toBe(false);
    expect(breaker.shouldTry(peer).allow).toBe(true);
  });

  test('allows one automatic force probe every 10 minutes while disabled', () => {
    let now = 0;
    const breaker = new RtcDialBreaker({
      now: () => now,
      disableAfter: 1,
      breakerMs: 30_000,
    });
    const peer = 'p';
    breaker.noteFailure(peer, 'timeout', 'f1');
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: false, disabled: true });

    now = RTC_DIAL_FORCE_PROBE_MS - 1;
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: false, disabled: true });
    now += 1;
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: true, disabled: true });
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: true, disabled: true });
    expect(breaker.isDisabled(peer)).toBe(true);

    breaker.beginAttempt(peer, 'probe-1');
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: false, disabled: true });
    breaker.noteFailure(peer, 'ice', 'probe-1');
    now += RTC_DIAL_FORCE_PROBE_MS * 2 - 1;
    expect(breaker.shouldTry(peer).allow).toBe(false);
    now += 1;
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: true, disabled: true });
  });

  test('presence return keeps escalation and allows one probe; a relay rearm source is gone', () => {
    const now = { t: 0 };
    const rearms: Array<{ source: string; levelBefore: number; levelAfter: number }> = [];
    const breaker = new RtcDialBreaker({
      now: () => now.t,
      disableAfter: 10,
      onRearm: (event) => rearms.push(event),
    });
    const peer = 'ec42f364';
    openCooldownRounds(breaker, peer, now, 5);
    const before = breaker.snapshot(peer);
    expect(before).toMatchObject({ disabled: true, level: 5 });
    expect(before.failures).toBeGreaterThanOrEqual(10);

    expect(breaker.rearmDisabled(peer, 'presence-return')).toBe(true);
    expect(breaker.isDisabled(peer)).toBe(false);
    expect(breaker.snapshot(peer)).toMatchObject({
      level: 4,
      failures: before.failures,
      cooling: false,
    });
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(rearms).toMatchObject([{ source: 'presence-return', levelBefore: 5, levelAfter: 4 }]);

    breaker.noteFailure(peer, 'timeout', 'probe');
    expect(breaker.isDisabled(peer)).toBe(true);
    expect(breaker.snapshot(peer).level).toBe(5);
    expect(breaker.shouldTry(peer).allow).toBe(false);

    expect(breaker.rearmDisabled(peer, 'peer-endpoint')).toBe(true);
    expect(breaker.snapshot(peer)).toMatchObject({ level: 0, failures: 0, disabled: false });
    expect(rearms.at(-1)).toMatchObject({
      source: 'peer-endpoint',
      levelBefore: 5,
      levelAfter: 0,
    });
  });

  test('disabled or ceiling cooling declines offers; lower cooling still accepts', () => {
    const now = { t: 0 };
    const breaker = new RtcDialBreaker({ now: () => now.t, disableAfter: 1_000 });
    const peer = 'ec42f364';
    openCooldownRounds(breaker, peer, now, RTC_ANSWER_REFUSE_LEVEL - 1);
    expect(breaker.snapshot(peer).level).toBe(RTC_ANSWER_REFUSE_LEVEL - 1);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(true);
    expect(breaker.shouldAcceptAnswer(peer, now.t, { respondsToOurRequest: true })).toBe(true);

    openCooldownRounds(breaker, peer, now, 1);
    expect(breaker.snapshot(peer)).toMatchObject({
      level: RTC_ANSWER_REFUSE_LEVEL,
      disabled: false,
      cooling: true,
    });
    expect(breaker.shouldAcceptAnswer(peer)).toBe(true);
    expect(breaker.shouldAcceptAnswer(peer, now.t, { respondsToOurRequest: true })).toBe(true);
    expect(breaker.inboundBlock(peer)).toBeNull();
    breaker.noteAnswerAccepted(peer);
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
    expect(breaker.shouldAcceptAnswer(peer, now.t, { respondsToOurRequest: true })).toBe(true);
    expect(breaker.inboundBlock(peer)).toBe('cooling');

    const disabled = new RtcDialBreaker({ now: () => 0, disableAfter: 3 });
    for (let i = 0; i < 3; i += 1) disabled.noteFailure(peer, 'timeout', `d${i}`);
    expect(disabled.shouldAcceptAnswer(peer)).toBe(false);
    expect(disabled.shouldAcceptAnswer(peer, 0, { respondsToOurRequest: true })).toBe(false);
    expect(disabled.inboundBlock(peer)).toBe('disabled');
  });

  test('rearm log keeps source and adds level before/after', () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    const breaker = createGatewayRtcDialBreaker({ now: () => 0, disableAfter: 3 });
    const peer = 'ec42f364';
    try {
      for (let i = 0; i < 3; i += 1) breaker.noteFailure(peer, 'timeout', `f${i}`);
      expect(breaker.rearmDisabled(peer, 'peer-capabilities')).toBe(true);
      const line = lines.find(
        (row) => row.includes('breaker rearm') && row.includes(`peer=${peer}`)
      );
      expect(line).toContain('source=peer-capabilities');
      expect(line).toContain('level_before=1');
      expect(line).toContain('level_after=0');
    } finally {
      console.log = orig;
    }
  });

  test('a channel that dies at 10s does not clear disabled; 60s healthy does', () => {
    let now = 0;
    const dead = new RtcDialBreaker({ now: () => now, disableAfter: 1 });
    const peer = 'p';
    dead.noteFailure(peer, 'timeout', 'f1', now);
    now = RTC_DIAL_FORCE_PROBE_MS;
    dead.beginAttempt(peer, 'probe');
    dead.noteChannelEstablished(peer, 'ok', now);
    expect(dead.isDisabled(peer)).toBe(true);
    now += 10_000;
    expect(dead.noteHealthy(peer, now)).toBe(false);
    expect(dead.isDisabled(peer)).toBe(true);
    dead.noteFailure(peer, 'liveness-timeout', 'dead', now);
    now += RTC_DIAL_BREAKER_HEALTHY_MS;
    expect(dead.noteHealthy(peer, now)).toBe(false);
    expect(dead.isDisabled(peer)).toBe(true);

    const unstable = new RtcDialBreaker({ now: () => now, disableAfter: 1 });
    unstable.noteFailure(peer, 'timeout', 'f1', now);
    const unstableOpened = now;
    unstable.noteChannelEstablished(peer, 'ok', unstableOpened);
    unstable.noteUnstable(peer, 60_000, unstableOpened + 10_000);
    expect(unstable.isDisabled(peer)).toBe(true);
    expect(unstable.noteHealthy(peer, unstableOpened + RTC_DIAL_BREAKER_HEALTHY_MS)).toBe(false);
    expect(unstable.isDisabled(peer)).toBe(true);

    const survived = new RtcDialBreaker({ now: () => now, disableAfter: 1 });
    const openedAt = now;
    survived.noteFailure(peer, 'timeout', 'f1', openedAt);
    survived.noteChannelEstablished(peer, 'ok', openedAt);
    expect(survived.isDisabled(peer)).toBe(true);
    expect(survived.noteHealthy(peer, openedAt + RTC_DIAL_BREAKER_HEALTHY_MS - 1)).toBe(false);
    expect(survived.isDisabled(peer)).toBe(true);
    now = openedAt + RTC_DIAL_BREAKER_HEALTHY_MS;
    expect(survived.noteHealthy(peer, now)).toBe(true);
    expect(survived.isDisabled(peer)).toBe(false);
  });

  test('mutually disabled peers recover on a force probe within 10 min', () => {
    let now = 1_000_000;
    const onA = new RtcDialBreaker({ now: () => now, disableAfter: 10 });
    const onB = new RtcDialBreaker({ now: () => now, disableAfter: 10 });
    for (let i = 0; i < 10; i += 1) {
      onA.noteFailure('B', 'timeout', `a${i}`, now);
      onB.noteFailure('A', 'timeout', `b${i}`, now);
      now += 1_000;
    }
    expect(onA.isDisabled('B')).toBe(true);
    expect(onB.isDisabled('A')).toBe(true);
    const disabledAt = now;
    expect(onA.inboundBlock('B', disabledAt)).toBe('disabled');
    expect(onB.inboundBlock('A', disabledAt)).toBe('disabled');
    let probes = 0;
    let declined = 0;
    let recoveredAt: number | null = null;
    const end = now + 24 * 3600 * 1000;
    while (now < end && recoveredAt == null) {
      now += 60_000;
      const pairs = [
        [onA, onB, 'B', 'A'],
        [onB, onA, 'A', 'B'],
      ] as const;
      for (const [me, other, peerId, otherId] of pairs) {
        const decision = me.shouldTry(peerId, now);
        if (!decision.allow) continue;
        probes += 1;
        me.beginAttempt(peerId, `p${probes}`);
        if (other.inboundBlock(otherId, now)) {
          declined += 1;
          continue;
        }
        const openedAt = now;
        me.noteChannelEstablished(peerId, `ok${probes}`, openedAt);
        other.noteChannelEstablished(otherId, `ok${probes}`, openedAt);
        if (!me.isDisabled(peerId) || !other.isDisabled(otherId)) {
          throw new Error('establish must not clear disabled');
        }
        now = openedAt + RTC_DIAL_BREAKER_HEALTHY_MS;
        me.noteHealthy(peerId, now);
        other.noteHealthy(otherId, now);
        if (!me.isDisabled(peerId) && !other.isDisabled(otherId)) {
          recoveredAt = now;
          break;
        }
      }
    }
    expect(recoveredAt).not.toBeNull();
    expect((recoveredAt ?? 0) - disabledAt).toBeLessThanOrEqual(
      RTC_DIAL_FORCE_PROBE_MS + RTC_DIAL_BREAKER_HEALTHY_MS + 60_000
    );
    expect(onA.isDisabled('B')).toBe(false);
    expect(onB.isDisabled('A')).toBe(false);
    expect(declined).toBeLessThan(probes);
  });

  test('inbound accept is one slot per interval and ignores the outbound probe', () => {
    let now = 0;
    const breaker = new RtcDialBreaker({ now: () => now, disableAfter: 1 });
    const peer = 'p';
    breaker.noteFailure(peer, 'timeout', 'f1');
    expect(breaker.inboundBlock(peer)).toBe('disabled');
    expect(breaker.shouldAcceptAnswer(peer)).toBe(false);
    now = RTC_DIAL_FORCE_PROBE_MS;
    expect(breaker.inboundBlock(peer)).toBeNull();
    expect(breaker.shouldAcceptAnswer(peer)).toBe(true);
    breaker.beginAttempt(peer, 'probe');
    expect(breaker.shouldTry(peer)).toMatchObject({ allow: false, disabled: true });
    expect(breaker.inboundBlock(peer)).toBeNull();
    breaker.noteInboundAccepted(peer);
    expect(breaker.inboundBlock(peer, now + 1_000)).toBeNull();
    now += RTC_FORCE_PROBE_INBOUND_GRACE_MS;
    expect(breaker.inboundBlock(peer)).toBe('disabled');
    expect(breaker.shouldTry(peer).acceptInbound).toBe(false);
  });

  test('remote refusal cools without raising level or counting a failure', () => {
    let now = 1_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    const peer = 'p';
    breaker.noteFailure(peer, 'timeout', 'a1');
    const before = breaker.snapshot(peer);
    breaker.noteRemoteRefusal(peer, now + 120_000);
    expect(breaker.snapshot(peer)).toMatchObject({
      failures: before.failures,
      level: before.level,
      cooling: true,
      until: now + 120_000,
      disabled: false,
      lastFailureKind: before.lastFailureKind,
    });
    expect(breaker.shouldTry(peer).allow).toBe(false);
    breaker.noteRemoteRefusal(peer, now + 1_000);
    breaker.noteRemoteRefusal(peer, null);
    breaker.noteRemoteRefusal(peer, now - 1);
    expect(breaker.snapshot(peer).until).toBe(now + 120_000);
    now += 120_000;
    expect(breaker.shouldTry(peer).allow).toBe(true);
    const disabled = new RtcDialBreaker({ now: () => now, disableAfter: 1 });
    disabled.noteFailure(peer, 'timeout', 'd1', now);
    expect(disabled.refusalCooldown(peer, now).retryAfterMs).toBe(RTC_DIAL_FORCE_PROBE_MS);
  });

  test('remote refusal and unstable cooling clear on a full rearm, not on presence alone', () => {
    const now = 1_000;
    const breaker = new RtcDialBreaker({ now: () => now });
    const peer = 'p';
    breaker.noteUnstable(peer, 30 * 60 * 1000, now);
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.rearmDisabled(peer, 'peer-endpoint')).toBe(true);
    expect(breaker.shouldTry(peer).allow).toBe(true);
    expect(breaker.snapshot(peer).lastFailureKind).toBeNull();

    breaker.noteRemoteRefusal(peer, now + 1e12);
    expect(breaker.snapshot(peer).until).toBe(now + 30 * 60 * 1000);
    expect(breaker.shouldTry(peer).allow).toBe(false);
    expect(breaker.rearmDisabled(peer, 'peer-capabilities')).toBe(true);
    expect(breaker.shouldTry(peer).allow).toBe(true);

    breaker.noteUnstable(peer, 60_000, now);
    expect(breaker.rearmDisabled(peer, 'presence-return')).toBe(true);
    expect(breaker.snapshot(peer).lastFailureKind).toBe('unstable-dc');
  });

  test('uplink decay restores only the refusal wait, not the escalation cooldown', () => {
    let now = 1_000;
    const breaker = new RtcDialBreaker({ now: () => now, breakerMs: 30_000 });
    const peer = 'p';
    for (let round = 0; round < 3; round += 1) {
      const until = breaker.snapshot(peer).until;
      if (until != null && until > now) now = until;
      for (let i = 0; i < 3; i += 1) breaker.noteFailure(peer, 'timeout', `r${round}-${i}`);
    }
    const escalated = breaker.snapshot(peer);
    expect(escalated.until).toBeGreaterThan(now + 60_000);
    const refusalUntil = now + 60_000;
    breaker.noteRemoteRefusal(peer, refusalUntil);
    expect(breaker.snapshot(peer).until).toBe(escalated.until);
    expect(breaker.rearmDisabled(peer, 'uplink-url-changed')).toBe(true);
    expect(breaker.snapshot(peer).level).toBe(escalated.level - 1);
    expect(breaker.snapshot(peer).until).toBe(refusalUntil);
    expect(breaker.honoursRemoteRefusal(peer)).toBe(true);
    expect(breaker.rearmDisabled(peer, 'ice-config')).toBe(true);
    expect(breaker.honoursRemoteRefusal(peer)).toBe(false);
    expect(breaker.shouldTry(peer).allow).toBe(true);
  });

  test('foreign timeouts stay uncounted until the established DC is lost', () => {
    let now = 1_000_000;
    const breaker = new RtcDialBreaker({ now: () => now, disableAfter: 3 });
    breaker.beginAttempt('p', 'dc:1');
    breaker.noteChannelEstablished('p', 'dc:1');
    now += 600_000;
    breaker.beginAttempt('p', 'dc:2');
    expect(breaker.noteFailure('p', 'timeout', 'dc:2').counted).toBe(false);
    expect(breaker.snapshot('p').failures).toBe(0);
    breaker.noteChannelLost('p', 'dc:1');
    for (let i = 3; i < 6; i += 1) {
      now += 600_000;
      breaker.beginAttempt('p', `dc:${i}`);
      expect(breaker.noteFailure('p', 'timeout', `dc:${i}`).counted).toBe(true);
    }
    expect(breaker.snapshot('p').failures).toBeGreaterThan(0);
  });
});

function openCooldownRounds(
  breaker: RtcDialBreaker,
  peer: string,
  now: { t: number },
  rounds: number
): void {
  for (let round = 0; round < rounds; round += 1) {
    const until = breaker.snapshot(peer).until;
    if (until != null && until > now.t) now.t = until;
    for (let i = 0; i < RTC_DIAL_BREAKER_FAILS; i += 1) {
      breaker.noteFailure(peer, 'timeout', `r${round}-${i}`);
    }
  }
}

describe('PeerManager DataChannel breaker', () => {
  const fixtures: Array<{ close: () => void; stop?: () => Promise<void> }> = [];
  afterEach(async () => {
    while (fixtures.length) {
      const item = fixtures.pop();
      await item?.stop?.();
      item?.close();
    }
    delete process.env.VIBETERM_RTC_DIAL_BREAKER_MS;
    delete process.env.VIBETERM_RTC_DIAL_DISABLE_AFTER;
  });

  async function setupManager(opts?: { breakerMs?: string; disableAfter?: string }) {
    if (opts?.breakerMs) process.env.VIBETERM_RTC_DIAL_BREAKER_MS = opts.breakerMs;
    if (opts?.disableAfter) process.env.VIBETERM_RTC_DIAL_DISABLE_AFTER = opts.disableAfter;
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: '[]',
      inventoryJson: '{}',
      directCapable: true,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    let dcCalls = 0;
    const rtc = {
      available: true,
      connectToPeer: async () => {
        dcCalls += 1;
        throw new Error('dc-fail');
      },
    } as unknown as RtcPeerManager;
    const remotes: Array<import('@vibeterm/shared/link').LinkSession> = [];
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store, undefined, {
        wsFactory: () => {
          throw new Error('no-ws');
        },
      }),
      peerPort: 0,
      startServer: false,
      rtc,
      linkFactory: async () => {
        const [local, remote] = createInMemoryLinkPair();
        echoQuiesceCaps(remote);
        remotes.push(remote);
        return local;
      },
    });
    fixtures.push({ close, stop: () => manager.stop() });
    return { manager, peer, store, dcCalls: () => dcCalls, remotes };
  }

  async function dropLive(manager: PeerManager, peerNodeId: string): Promise<void> {
    if (!manager.transportOf(peerNodeId)) return;
    const link = await manager.getLink(peerNodeId);
    link.close('drop');
    await waitUntil(() => manager.transportOf(peerNodeId) === null);
  }

  async function tripBreaker(
    manager: PeerManager,
    peerNodeId: string,
    dcCalls: () => number,
    opts: { keepFinalLive?: boolean } = {}
  ): Promise<void> {
    await dropLive(manager, peerNodeId);
    const start = dcCalls();
    while (dcCalls() - start < RTC_DIAL_BREAKER_FAILS) {
      const link = await manager.getLink(peerNodeId);
      expect(manager.transportOf(peerNodeId)).toBe('ws-secure');
      if (opts.keepFinalLive && dcCalls() - start >= RTC_DIAL_BREAKER_FAILS) return;
      link.close('drop');
      await waitUntil(() => manager.transportOf(peerNodeId) === null);
    }
  }

  test('3 consecutive DC failures stop RTC while ws-secure is still selected', async () => {
    const { manager, peer, dcCalls } = await setupManager();
    await tripBreaker(manager, peer.nodeId, dcCalls);
    expect(dcCalls()).toBeGreaterThanOrEqual(RTC_DIAL_BREAKER_FAILS);
    const frozen = dcCalls();
    const link = await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    expect(link).toBeTruthy();
    const detail = manager.linkDetailOf(peer.nodeId);
    expect(detail.dcBreaker.cooling).toBe(true);
    expect(detail.dcBreaker.failures).toBeGreaterThanOrEqual(RTC_DIAL_BREAKER_FAILS);
    expect(detail.dcBreaker.level).toBeGreaterThanOrEqual(1);
  });

  test('short-lived DC does not reset the breaker; cooling keeps relay/ws-secure', async () => {
    const { manager, peer, dcCalls } = await setupManager();
    await tripBreaker(manager, peer.nodeId, dcCalls);
    const afterTrip = dcCalls();
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(afterTrip);
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const [dcLocal, dcRemote] = createInMemoryLinkPair();
    echoQuiesceCaps(dcRemote);
    expect(manager.adoptLink(peer.nodeId, dcLocal, 'dc', peer.nodeId)).toBe(dcLocal);
    dcLocal.close('drop-dc');
    await waitUntil(() => manager.transportOf(peer.nodeId) !== 'dc');
    const frozen = dcCalls();
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    expect(manager.linkDetailOf(peer.nodeId).dcBreaker.cooling).toBe(true);
  });

  test('endpoint/direct-capable change does not reset the breaker', async () => {
    const { manager, peer, remotes, dcCalls, store } = await setupManager();
    await tripBreaker(manager, peer.nodeId, dcCalls);
    const frozen = dcCalls();
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen);
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    const liveRemote = remotes.at(-1);
    expect(liveRemote).toBeTruthy();
    liveRemote?.ctl.send(
      encodeJsonBytes({
        t: 'node.status',
        endpoints: ['ws://127.0.0.1:9/peer'],
        inventory: {},
        direct_capable: true,
      })
    );
    await waitUntil(() => {
      const cached = store.listPeers().find((row) => row.nodeId === peer.nodeId);
      return Boolean(cached?.endpointsJson && cached.endpointsJson !== '[]');
    });
    await dropLive(manager, peer.nodeId);
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen);
  });

  test('forced probe allows exactly one DC attempt during cooldown', async () => {
    const { manager, peer, dcCalls } = await setupManager();
    await tripBreaker(manager, peer.nodeId, dcCalls);
    const frozen = dcCalls();
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen);
    manager.forceDcProbe(peer.nodeId);
    await waitUntil(() => dcCalls() > frozen);
    expect(dcCalls()).toBe(frozen + 1);
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen + 1);
  });

  test('recovers RTC dials after breaker expiry', async () => {
    const { manager, peer, dcCalls } = await setupManager({ breakerMs: '40' });
    await tripBreaker(manager, peer.nodeId, dcCalls);
    const frozen = dcCalls();
    await dropLive(manager, peer.nodeId);
    await Bun.sleep(50);
    await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBeGreaterThan(frozen);
  });

  test('disabled DC upgrade keeps ws-secure and does not redial after cooldown', async () => {
    const { manager, peer, dcCalls } = await setupManager({
      breakerMs: '40',
      disableAfter: String(RTC_DIAL_BREAKER_FAILS),
    });
    await tripBreaker(manager, peer.nodeId, dcCalls, { keepFinalLive: true });
    expect(manager.linkDetailOf(peer.nodeId).dcBreaker.disabled).toBe(true);
    const frozen = dcCalls();
    await Bun.sleep(50);
    const link = await manager.getLink(peer.nodeId);
    expect(dcCalls()).toBe(frozen);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    expect(link).toBeTruthy();
    manager.forceDcProbe(peer.nodeId);
    await waitUntil(() => dcCalls() > frozen);
    expect(dcCalls()).toBe(frozen + 1);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
  });

  test('disabled DC upgrade does not retry when the same peer session reconnects', async () => {
    const { manager, peer, dcCalls } = await setupManager({
      breakerMs: '60000',
      disableAfter: String(RTC_DIAL_BREAKER_FAILS),
    });
    await tripBreaker(manager, peer.nodeId, dcCalls, { keepFinalLive: true });
    expect(manager.linkDetailOf(peer.nodeId).dcBreaker.disabled).toBe(true);
    const frozen = dcCalls();
    const level = manager.linkDetailOf(peer.nodeId).dcBreaker.level;

    await dropLive(manager, peer.nodeId);
    const link = await manager.getLink(peer.nodeId);
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));

    expect(dcCalls()).toBe(frozen);
    expect(manager.linkDetailOf(peer.nodeId).dcBreaker.disabled).toBe(true);
    expect(manager.linkDetailOf(peer.nodeId).dcBreaker.level).toBe(level);
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    expect(link).toBeTruthy();
  });

  test('a second DC dial joins or skips the in-flight attempt instead of opening another PC', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: '[]',
      inventoryJson: '{}',
      directCapable: true,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    let dcCalls = 0;
    const rejectors: Array<(err: Error) => void> = [];
    const rtc = {
      available: true,
      currentIceConfig: () => ({ stun: [] as string[], turn: null }),
      connectToPeer: () => {
        dcCalls += 1;
        return new Promise((_resolve, reject) => {
          rejectors.push((err) => reject(err));
        });
      },
    } as unknown as RtcPeerManager;
    const remotes: Array<import('@vibeterm/shared/link').LinkSession> = [];
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store, undefined, {
        wsFactory: () => {
          throw new Error('no-ws');
        },
      }),
      peerPort: 0,
      startServer: false,
      rtc,
      linkFactory: async () => {
        const [local, remote] = createInMemoryLinkPair();
        echoQuiesceCaps(remote);
        remotes.push(remote);
        return local;
      },
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const first = manager.getLink(peer.nodeId);
    await waitUntil(() => dcCalls === 1);
    manager.forceDcProbe(peer.nodeId);
    await Bun.sleep(20);
    expect(dcCalls).toBe(1);
    rejectors[0]?.(new Error('dc-fail'));
    await first;
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
  });

  test('an aborted DC dial releases the single-flight slot so forceDcProbe can start another', async () => {
    const { db, close } = createMigratedAuthDb();
    fixtures.push({ close });
    const store = new UserStore(db);
    seedUser(store);
    const self = seedNodeIdentity(store, 'user-1');
    const peer = seedNodeIdentity(store, 'user-1');
    store.upsertPeer({
      nodeId: peer.nodeId,
      name: 'peer',
      endpointsJson: '[]',
      inventoryJson: '{}',
      directCapable: true,
      lastSeenAt: Date.now(),
      listVersion: 1,
    });
    let dcCalls = 0;
    const rtc = {
      available: true,
      currentIceConfig: () => ({ stun: [] as string[], turn: null }),
      ready: async () => true,
      connectToPeer: (_id: string, _signaling: unknown, opts?: { signal?: AbortSignal }) => {
        dcCalls += 1;
        return new Promise((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (opts?.signal?.aborted) fail();
          else opts?.signal?.addEventListener('abort', fail, { once: true });
        });
      },
    } as unknown as RtcPeerManager;
    const remotes: Array<import('@vibeterm/shared/link').LinkSession> = [];
    const manager = new PeerManager({
      identity: self,
      userStore: store,
      uplink: dummyUplink(self, store, undefined, {
        wsFactory: () => {
          throw new Error('no-ws');
        },
      }),
      peerPort: 0,
      startServer: false,
      rtc,
      linkFactory: async () => {
        const [local, remote] = createInMemoryLinkPair();
        echoQuiesceCaps(remote);
        remotes.push(remote);
        return local;
      },
    });
    fixtures.push({ close, stop: () => manager.stop() });
    const first = manager.getLink(peer.nodeId);
    await waitUntil(() => dcCalls === 1);
    await first;
    expect(manager.transportOf(peer.nodeId)).toBe('ws-secure');
    await waitUntil(() => manager.quiesceCapableOf(peer.nodeId));
    manager.forceDcProbe(peer.nodeId);
    await waitUntil(() => dcCalls === 2, 1_000);
    expect(dcCalls).toBe(2);
  });
});
