import { describe, expect, test } from 'bun:test';
import type { LinkSession } from '@vibeterm/shared/link';
import {
  DcUpgradeCoordinator,
  type DcUpgradeLivePeer,
  type DcUpgradePorts,
} from './peer-dc-upgrade';
import {
  PERMANENT_FAILURE_HOLD_MS,
  isBackgroundDcUpgradeBlocked,
  noteBackgroundDcUpgradeAttempt,
} from './peer-dc-upgrade-gate';
import { DC_PRESENCE_ABSENCE_MS } from './peer-reconnect-wake';
import { RTC_DIAL_BREAKER_FAILS, RTC_DIAL_FORCE_PROBE_MS } from './rtc/rtc-dial-breaker';
import { RTC_DIAL_FORCE_PROBE_JITTER_MS } from './rtc/rtc-force-probe';
import type { MeshScheduler, PeerTransportKind } from './types';

class ManualScheduler implements MeshScheduler {
  nowMs = 1_000;
  readonly sleeps: number[] = [];
  private sleepers: Array<{
    at: number;
    resolve: () => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort: () => void;
  }> = [];

  now(): number {
    return this.nowMs;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    this.sleeps.push(ms);
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        return;
      }
      const sleeper = {
        at: this.nowMs + ms,
        resolve: () => {
          signal?.removeEventListener('abort', sleeper.onAbort);
          resolve();
        },
        reject: (error: Error) => {
          signal?.removeEventListener('abort', sleeper.onAbort);
          reject(error);
        },
        signal,
        onAbort: () => {
          this.sleepers = this.sleepers.filter((row) => row !== sleeper);
          sleeper.reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
        },
      };
      this.sleepers.push(sleeper);
      signal?.addEventListener('abort', sleeper.onAbort, { once: true });
    });
  }

  interval(): { clear: () => void } {
    return { clear() {} };
  }

  async advance(ms: number): Promise<void> {
    this.nowMs += ms;
    const due = this.sleepers.filter((row) => row.at <= this.nowMs);
    this.sleepers = this.sleepers.filter((row) => row.at > this.nowMs);
    for (const sleeper of due) sleeper.resolve();
    await flushMicrotasks();
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

function fakeSession(): LinkSession {
  return { close() {} } as unknown as LinkSession;
}

function livePeer(nodeId: string, transport: PeerTransportKind = 'ws-secure'): DcUpgradeLivePeer {
  return {
    retiring: false,
    transport,
    peerNodeId: nodeId,
    quiesceCapable: true,
    session: fakeSession(),
    dcAttemptId: null,
  };
}

/**
 * ensureDc 端口按生产接线（peer-wire-paths canDialPath + PeerDialer.dialPath）的 DC 门复刻：
 * 已有 DC 路径 / 不能拨 / 熔断不放行 / 永久失败抑制都不拨；真正拨号时消耗到期探测。
 * 拨号失败与生产一样异步落账（dialPath 是异步的）。
 */
function makeCoordinator(
  opts: {
    scheduler?: MeshScheduler;
    recordDialFailure?: boolean;
    dcProven?: boolean;
  } = {}
) {
  const scheduler = opts.scheduler ?? new ManualScheduler();
  const live = new Map<string, DcUpgradeLivePeer>();
  const dcPaths = new Map<string, DcUpgradeLivePeer>();
  const lostDirect = new Set<string>();
  const stop = new AbortController();
  const dials: string[] = [];
  const availability = { dc: true };
  /** dialBlocked：ensurePaths 的策略门（暂停、旧对端、永久失败 hold）挡住；relayMode：模式不许直连。 */
  const policy = { dialBlocked: false, relayMode: false };
  const ensureDc = (nodeId: string) => {
    if (!live.has(nodeId) || dcPaths.has(nodeId) || !availability.dc) return;
    if (policy.dialBlocked || policy.relayMode) return;
    const breaker = coordinator.dcBreaker;
    if (!breaker.shouldTry(nodeId).allow) return;
    if (isBackgroundDcUpgradeBlocked(breaker, nodeId, scheduler.now())) return;
    noteBackgroundDcUpgradeAttempt(breaker, nodeId, scheduler.now());
    dials.push(nodeId);
    if (opts.recordDialFailure) {
      const attemptId = `dial-${dials.length}`;
      breaker.beginAttempt(nodeId, attemptId);
      void Promise.resolve().then(() => breaker.noteFailure(nodeId, 'timeout', attemptId));
    }
  };
  const ports: DcUpgradePorts = {
    scheduler,
    live: () => live,
    dcPaths: (nodeId) =>
      [...dcPaths.values()].filter((row) => !nodeId || row.peerNodeId === nodeId),
    ensureDc: (nodeId) => ensureDc(nodeId),
    dcInflight: () => undefined,
    shouldTryDc: (nodeId) => !policy.relayMode && coordinator.dcBreaker.shouldTry(nodeId).allow,
    outboundDirectAllowed: () => !policy.relayMode,
    dcCapable: () => availability.dc,
    emitLinkInfo: () => {},
    log: () => {},
    stopped: () => stop.signal.aborted,
    stopSignal: () => stop.signal,
    lostDirect: () => lostDirect,
    dcProven: () => opts.dcProven === true,
  };
  const coordinator = new DcUpgradeCoordinator(ports);
  /** 15 s 扫描里 ensurePaths 的 DC 腿。 */
  const scan = () => {
    for (const nodeId of live.keys()) ensureDc(nodeId);
  };
  return { coordinator, live, dcPaths, dials, lostDirect, stop, availability, policy, scan };
}

function disablePeer(coordinator: DcUpgradeCoordinator, peer: string): void {
  for (let i = 0; i < 10; i += 1) {
    coordinator.dcBreaker.noteFailure(peer, 'timeout', `f${i}-${peer}-${Math.random()}`);
  }
}

describe('DcUpgradeCoordinator disabled DC upgrade', () => {
  test('wake sources re-arm disabled peers while an automatic probe is scheduled', () => {
    const { coordinator, live, dials } = makeCoordinator();
    const peer = 'peer-a';
    live.set(peer, livePeer(peer));
    disablePeer(coordinator, peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);
    coordinator.armDcUpgradeRetry(peer);
    expect(dials).toEqual([]);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);

    coordinator.onLocalFingerprintChanged();
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);

    disablePeer(coordinator, peer);
    coordinator.onPeerEndpointChanged(peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);

    disablePeer(coordinator, peer);
    coordinator.onUplinkSwitched();
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);

    disablePeer(coordinator, peer);
    coordinator.onPeerCapabilitiesChanged(peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);

    disablePeer(coordinator, peer);
    coordinator.retryDcUpgrade(peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);
    coordinator.dispose();
  });

  test('disabled state does not drop a live ws-secure peer', () => {
    const { coordinator, live, dials, scan } = makeCoordinator();
    const peer = 'peer-b';
    const session = fakeSession();
    live.set(peer, { ...livePeer(peer), session });
    disablePeer(coordinator, peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);
    expect(live.get(peer)?.transport).toBe('ws-secure');
    expect(live.get(peer)?.session).toBe(session);
    scan();
    expect(dials).toEqual([]);
    coordinator.dispose();
  });

  test('disabled breaker dials once when the scheduled probe is due', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, scan } = makeCoordinator({
      scheduler,
      recordDialFailure: true,
    });
    const peer = 'peer-probe';
    live.set(peer, livePeer(peer));
    disablePeer(coordinator, peer);

    scan();
    expect(dials).toEqual([]);
    await scheduler.advance(RTC_DIAL_FORCE_PROBE_MS - 1);
    scan();
    await flushMicrotasks();
    expect(dials).toEqual([]);
    await scheduler.advance(RTC_DIAL_FORCE_PROBE_JITTER_MS + 1);
    scan();
    await flushMicrotasks();
    expect(dials).toEqual([peer]);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);

    coordinator.onPeerEndpointChanged(peer);
    await flushMicrotasks();
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);
    expect(dials).toEqual([peer, peer]);
    coordinator.dispose();
  });

  test('scan skips peers whose last DC failure is permanent', async () => {
    const { coordinator, live, dials, scan } = makeCoordinator();
    const peer = 'peer-nosrflx';
    live.set(peer, livePeer(peer, 'relay'));
    coordinator.dcBreaker.noteFailure(peer, 'no srflx candidates', 'a1');
    scan();
    await flushMicrotasks();
    expect(dials).toEqual([]);
    coordinator.dispose();
  });

  test('permanent failure hold expires after 60 min then one probe; a fresh failure re-arms', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, scan } = makeCoordinator({ scheduler });
    const peer = 'peer-hold';
    live.set(peer, livePeer(peer, 'relay'));
    coordinator.dcBreaker.noteFailure(peer, 'no srflx candidates', 'h1');
    scan();
    expect(dials).toEqual([]);

    await scheduler.advance(PERMANENT_FAILURE_HOLD_MS - 1);
    scan();
    expect(dials).toEqual([]);

    await scheduler.advance(1);
    scan();
    expect(dials).toEqual([peer]);

    scan();
    expect(dials).toEqual([peer]);

    coordinator.dcBreaker.noteFailure(peer, 'no srflx candidates', 'h2');
    scan();
    expect(dials).toEqual([peer]);

    await scheduler.advance(PERMANENT_FAILURE_HOLD_MS);
    scan();
    expect(dials).toEqual([peer, peer]);
    coordinator.dispose();
  });

  test('released probe 建 DC 后立刻清 hold，不等 noteHealthy；新永久失败再武装', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, scan } = makeCoordinator({ scheduler });
    const peer = 'peer-established';
    live.set(peer, livePeer(peer, 'relay'));
    coordinator.dcBreaker.noteFailure(peer, 'no srflx candidates', 'e1');
    scan();
    expect(dials).toEqual([]);
    await scheduler.advance(PERMANENT_FAILURE_HOLD_MS);
    scan();
    expect(dials).toEqual([peer]);
    expect(isBackgroundDcUpgradeBlocked(coordinator.dcBreaker, peer, scheduler.now())).toBe(true);

    coordinator.dcBreaker.noteChannelEstablished(peer, 'ok');
    expect(isBackgroundDcUpgradeBlocked(coordinator.dcBreaker, peer, scheduler.now())).toBe(false);
    scan();
    expect(dials).toEqual([peer, peer]);

    coordinator.dcBreaker.noteFailure(peer, 'no srflx candidates', 'e2');
    expect(isBackgroundDcUpgradeBlocked(coordinator.dcBreaker, peer, scheduler.now())).toBe(true);
    scan();
    expect(dials).toEqual([peer, peer]);
    coordinator.dispose();
  });

  test('a scheduled probe does not clear disabled; capability rearm does', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, scan } = makeCoordinator({
      scheduler,
      recordDialFailure: true,
    });
    const peer = 'peer-disabled-hold';
    live.set(peer, livePeer(peer));
    disablePeer(coordinator, peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);
    await scheduler.advance(RTC_DIAL_FORCE_PROBE_MS + RTC_DIAL_FORCE_PROBE_JITTER_MS);
    scan();
    await flushMicrotasks();
    expect(dials).toEqual([peer]);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);
    coordinator.onPeerCapabilitiesChanged(peer);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(false);
    expect(coordinator.dcBreaker.snapshot(peer).failures).toBeGreaterThan(0);
    await flushMicrotasks();
    expect(dials).toEqual([peer, peer]);
    coordinator.dispose();
  });

  test('cancels a scheduled disabled probe when stopped, live is lost, or DC is unavailable', async () => {
    const stoppedScheduler = new ManualScheduler();
    const stopped = makeCoordinator({ scheduler: stoppedScheduler });
    stopped.live.set('stopped', livePeer('stopped'));
    disablePeer(stopped.coordinator, 'stopped');
    stopped.coordinator.armDcUpgradeRetry('stopped');
    stopped.stop.abort(new Error('stopped'));
    stopped.coordinator.dispose();
    await stoppedScheduler.advance(RTC_DIAL_FORCE_PROBE_MS);
    expect(stopped.dials).toEqual([]);

    const missingScheduler = new ManualScheduler();
    const missing = makeCoordinator({ scheduler: missingScheduler });
    missing.live.set('missing', livePeer('missing'));
    disablePeer(missing.coordinator, 'missing');
    missing.coordinator.armDcUpgradeRetry('missing');
    missing.live.delete('missing');
    await missingScheduler.advance(RTC_DIAL_FORCE_PROBE_MS + RTC_DIAL_FORCE_PROBE_JITTER_MS);
    missing.scan();
    await flushMicrotasks();
    expect(missing.dials).toEqual([]);

    const unavailableScheduler = new ManualScheduler();
    const unavailable = makeCoordinator({ scheduler: unavailableScheduler });
    unavailable.live.set('unavailable', livePeer('unavailable'));
    unavailable.lostDirect.add('unavailable');
    disablePeer(unavailable.coordinator, 'unavailable');
    unavailable.coordinator.armDcUpgradeRetry('unavailable');
    unavailable.availability.dc = false;
    await unavailableScheduler.advance(RTC_DIAL_FORCE_PROBE_MS + RTC_DIAL_FORCE_PROBE_JITTER_MS);
    unavailable.scan();
    await flushMicrotasks();
    expect(unavailable.dials).toEqual([]);
    expect(unavailable.lostDirect.has('unavailable')).toBe(true);
  });
});

describe('DcUpgradeCoordinator relay flap vs presence return', () => {
  test('presence return after a long absence probes once and keeps escalation', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials } = makeCoordinator({ scheduler });
    const peer = 'ec42f364';
    live.set(peer, livePeer(peer, 'relay'));
    climbDisabled(coordinator, scheduler, peer);
    const before = coordinator.dcBreaker.snapshot(peer);
    expect(before.level).toBeGreaterThan(1);

    coordinator.noteRelayPresence(peer, false);
    scheduler.nowMs += DC_PRESENCE_ABSENCE_MS - 1;
    expect(coordinator.noteRelayPresence(peer, true)).toBe(false);
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);
    expect(coordinator.dcBreaker.snapshot(peer).level).toBe(before.level);
    expect(dials).toEqual([]);

    coordinator.noteRelayPresence(peer, false);
    scheduler.nowMs += DC_PRESENCE_ABSENCE_MS;
    expect(coordinator.noteRelayPresence(peer, true)).toBe(true);
    expect(coordinator.dcBreaker.snapshot(peer)).toMatchObject({
      disabled: false,
      level: before.level - 1,
      failures: before.failures,
    });
    expect(coordinator.dcBreaker.snapshot(peer).level).toBeGreaterThan(0);
    await flushMicrotasks();
    expect(dials).toEqual([peer]);

    coordinator.dcBreaker.noteFailure(peer, 'timeout', 'probe-fail');
    expect(coordinator.dcBreaker.isDisabled(peer)).toBe(true);
    coordinator.dispose();
  });
});

function climbDisabled(
  coordinator: DcUpgradeCoordinator,
  scheduler: ManualScheduler,
  peer: string
): void {
  for (let round = 0; round < 5; round += 1) {
    const until = coordinator.dcBreaker.snapshot(peer).until;
    if (until != null && until > scheduler.now()) scheduler.nowMs = until;
    for (let i = 0; i < RTC_DIAL_BREAKER_FAILS; i += 1) {
      coordinator.dcBreaker.noteFailure(peer, 'timeout', `c${round}-${i}`);
    }
  }
}

describe('DcUpgradeCoordinator review fixes', () => {
  test('lostDirect does not block the retry ladder or the scan', async () => {
    const { coordinator, live, dials, lostDirect, scan } = makeCoordinator();
    const peer = 'p';
    live.set(peer, livePeer(peer, 'relay'));
    lostDirect.add(peer);
    coordinator.armDcUpgradeRetry(peer);
    scan();
    await flushMicrotasks();
    expect(dials).toEqual([peer]);
    coordinator.dispose();
  });

  test('uplink switch keeps a decline retryAfter and does not dial immediately', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials } = makeCoordinator({ scheduler });
    live.set('p', livePeer('p', 'relay'));
    const until = scheduler.nowMs + 120_000;
    coordinator.dcBreaker.noteRemoteRefusal('p', until);
    coordinator.onUplinkSwitched();
    await flushMicrotasks();
    expect(dials).toEqual([]);
    expect(coordinator.dcBreaker.honoursRemoteRefusal('p')).toBe(true);
    expect(coordinator.dcBreaker.shouldTry('p').until).toBe(until);
    coordinator.dispose();
  });
});

describe('DcUpgradeCoordinator DC-loss retry over open DC paths', () => {
  test('a standby DC path stops the retry ladder; losing it re-arms', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dcPaths, dials } = makeCoordinator({ scheduler });
    const peer = 'p-standby';
    live.set(peer, livePeer(peer, 'ws-secure'));
    dcPaths.set(peer, livePeer(peer, 'dc'));
    coordinator.armDcUpgradeRetry(peer);
    expect(coordinator.dcUpgradeRetry.has(peer)).toBe(false);
    dcPaths.delete(peer);
    coordinator.armDcUpgradeRetry(peer);
    expect(scheduler.sleeps).toEqual([5_000]);
    await scheduler.advance(5_000);
    expect(dials).toEqual([peer]);
    coordinator.dispose();
  });

  test('health renewal covers a standby DC path that lived past the healthy window', () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dcPaths } = makeCoordinator({ scheduler, dcProven: true });
    const peer = 'p-health';
    live.set(peer, livePeer(peer, 'ws-secure'));
    dcPaths.set(peer, { ...livePeer(peer, 'dc'), linkSinceAt: scheduler.nowMs });
    coordinator.dcBreaker.noteFailure(peer, 'timeout', 'h1');
    expect(coordinator.dcBreaker.snapshot(peer).failures).toBe(1);
    scheduler.nowMs += 10 * 60 * 1000;
    coordinator.noteLiveDcHealth();
    expect(coordinator.dcBreaker.snapshot(peer).failures).toBe(0);
    coordinator.dispose();
  });

  test('a due disabled probe that ensurePaths does not dial ends the chain (no 0 ms loop)', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, policy } = makeCoordinator({ scheduler });
    const peer = 'p-blocked';
    live.set(peer, livePeer(peer, 'relay'));
    disablePeer(coordinator, peer);
    policy.dialBlocked = true;
    coordinator.armDcUpgradeRetry(peer);
    expect(scheduler.sleeps).toHaveLength(1);
    await scheduler.advance(RTC_DIAL_FORCE_PROBE_MS + RTC_DIAL_FORCE_PROBE_JITTER_MS);
    await scheduler.advance(0);
    expect(dials).toEqual([]);
    expect(scheduler.sleeps).toHaveLength(1);
    expect(coordinator.dcUpgradeRetry.has(peer)).toBe(false);
    coordinator.dispose();
  });

  test('mode relay: a due probe cancels the chain instead of re-arming at 0 ms', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, policy } = makeCoordinator({ scheduler });
    const peer = 'p-relay-mode';
    live.set(peer, livePeer(peer, 'relay'));
    disablePeer(coordinator, peer);
    coordinator.armDcUpgradeRetry(peer);
    policy.relayMode = true;
    await scheduler.advance(RTC_DIAL_FORCE_PROBE_MS + RTC_DIAL_FORCE_PROBE_JITTER_MS);
    await scheduler.advance(0);
    expect(dials).toEqual([]);
    expect(scheduler.sleeps.filter((ms) => ms === 0)).toEqual([]);
    expect(coordinator.dcUpgradeRetry.has(peer)).toBe(false);
    coordinator.dispose();
  });

  test('mode relay: a non-disabled retry chain stops at its next tick instead of idling', async () => {
    const scheduler = new ManualScheduler();
    const { coordinator, live, dials, policy } = makeCoordinator({ scheduler });
    const peer = 'p-relay-mode-retry';
    live.set(peer, livePeer(peer, 'relay'));
    coordinator.armDcUpgradeRetry(peer);
    expect(coordinator.dcUpgradeRetry.has(peer)).toBe(true);
    policy.relayMode = true;
    await scheduler.advance(120_000);
    await scheduler.advance(0);
    expect(dials).toEqual([]);
    expect(coordinator.dcUpgradeRetry.has(peer)).toBe(false);
    coordinator.dispose();
  });
});
