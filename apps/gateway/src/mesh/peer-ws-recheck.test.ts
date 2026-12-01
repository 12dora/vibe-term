import { afterEach, describe, expect, test } from 'bun:test';
import type { LinkSession } from '@vibeterm/shared/link';
import { DcUpgradeCoordinator, type DcUpgradeLivePeer } from './peer-dc-upgrade';
import { type WsRecheckLive, type WsRecheckPorts, WsRecheckScheduler } from './peer-ws-recheck';
import { ImmediateScheduler } from './test-support';
import {
  WS_RECHECK_BACKOFF_START_MS,
  WS_RECHECK_MIN_LINK_AGE_MS,
  resetWsRecheckEnvLogForTest,
} from './ws-recheck-policy';

const SELF = 'aa'.repeat(16);
const PEER = 'bb'.repeat(16);

function fakeSession(): LinkSession {
  return { close() {} } as unknown as LinkSession;
}

type DcLive = WsRecheckLive & DcUpgradeLivePeer;

function dcLive(rttMs: number, now: number): DcLive {
  return {
    peerNodeId: PEER,
    transport: 'dc',
    session: fakeSession(),
    retiring: false,
    rttMs,
    rttSamples: 5,
    linkSinceAt: now - WS_RECHECK_MIN_LINK_AGE_MS,
    quiesceCapable: true,
    dcAttemptId: 'dc:1',
  };
}

function makeRecheck(opts: { rttMs?: number } = {}) {
  let nowMs = 1_000_000;
  const live = new Map<string, DcLive>([[PEER, dcLive(opts.rttMs ?? 230, nowMs)]]);
  const dials: string[] = [];
  const flags = { busy: false, degraded: false, mode: 'auto' };
  let settle: () => void = () => undefined;
  const ports: WsRecheckPorts = {
    now: () => nowMs,
    selfId: () => SELF,
    live: (nodeId) => live.get(nodeId),
    mode: () => flags.mode,
    isDegraded: () => flags.degraded,
    hasWsEndpoints: () => true,
    busy: () => flags.busy,
    dial: (nodeId) => {
      dials.push(nodeId);
      return new Promise<void>((resolve) => {
        settle = resolve;
      });
    },
  };
  return {
    recheck: new WsRecheckScheduler(ports),
    live,
    dials,
    flags,
    advance: (ms: number) => {
      nowMs += ms;
    },
    settle: async () => {
      settle();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    },
  };
}

afterEach(() => {
  delete process.env.VIBETERM_WS_RECHECK;
  resetWsRecheckEnvLogForTest();
});

describe('WsRecheckScheduler', () => {
  test('live DC 230 ms：首次立刻复测，之后 5 min → 10 min 退避', async () => {
    const h = makeRecheck();
    expect(h.recheck.maybeRecheck(PEER)).toBe(true);
    expect(h.dials).toEqual([PEER]);
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    await h.settle();
    expect(h.recheck.backoffOf(PEER)).toBe(WS_RECHECK_BACKOFF_START_MS);
    h.advance(WS_RECHECK_BACKOFF_START_MS - 1);
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    h.advance(1);
    expect(h.recheck.maybeRecheck(PEER)).toBe(true);
    await h.settle();
    expect(h.recheck.backoffOf(PEER)).toBe(2 * WS_RECHECK_BACKOFF_START_MS);
    h.advance(2 * WS_RECHECK_BACKOFF_START_MS - 1);
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    expect(h.dials).toHaveLength(2);
  });

  test('live DC 换了 session：退避重置，立刻可复测', async () => {
    const h = makeRecheck();
    h.recheck.maybeRecheck(PEER);
    await h.settle();
    h.recheck.maybeRecheck(PEER);
    h.advance(1);
    const next = dcLive(230, 1_000_000);
    h.live.set(PEER, next);
    expect(h.recheck.maybeRecheck(PEER)).toBe(true);
    await h.settle();
    expect(h.recheck.backoffOf(PEER)).toBe(WS_RECHECK_BACKOFF_START_MS);
  });

  test('LAN DC 20 ms 不复测', () => {
    const h = makeRecheck({ rttMs: 20 });
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    expect(h.dials).toHaveLength(0);
  });

  test('VIBETERM_WS_RECHECK=off 不复测', () => {
    process.env.VIBETERM_WS_RECHECK = 'off';
    const h = makeRecheck();
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    expect(h.dials).toHaveLength(0);
  });

  test('别的升级 / 重掷在途时不复测', () => {
    const h = makeRecheck();
    h.flags.busy = true;
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    h.flags.busy = false;
    h.flags.degraded = true;
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    h.flags.degraded = false;
    h.flags.mode = 'direct';
    expect(h.recheck.maybeRecheck(PEER)).toBe(false);
    expect(h.dials).toHaveLength(0);
  });
});

describe('DcUpgradeCoordinator scan drives the ws recheck', () => {
  function makeCoordinator(opts: { dcInflight?: boolean; upgrading?: boolean } = {}) {
    const scheduler = new ImmediateScheduler();
    const live = new Map<string, DcLive>([[PEER, dcLive(230, scheduler.now())]]);
    const upgrading = new Map<string, Promise<LinkSession>>();
    if (opts.upgrading) upgrading.set(PEER, new Promise<LinkSession>(() => {}));
    const dcDials: string[] = [];
    const wsDials: string[] = [];
    const stop = new AbortController();
    const coordinator = new DcUpgradeCoordinator({
      scheduler,
      live: () => live,
      dialDc: async (nodeId) => {
        dcDials.push(nodeId);
        throw new Error('unexpected');
      },
      shouldTryDc: () => true,
      dcCapable: () => true,
      emitLinkInfo: () => {},
      log: () => {},
      stopped: () => stop.signal.aborted,
      stopSignal: () => stop.signal,
      isTrusted: () => true,
      pending: () => new Map(),
      upgrading: () => upgrading,
      hasDcInflight: () => opts.dcInflight === true,
      probeQuiesce: () => {},
      hasWsSecureCandidate: () => true,
      lostDirect: () => new Set(),
      wsRecheck: {
        now: () => scheduler.now(),
        selfId: () => SELF,
        live: (nodeId) => live.get(nodeId),
        mode: () => 'auto',
        isDegraded: () => false,
        hasWsEndpoints: () => true,
        busy: () => false,
        dial: async (nodeId) => {
          wsDials.push(nodeId);
          return null;
        },
      },
    });
    return { coordinator, dcDials, wsDials };
  }

  test('live DC：扫描只拨 ws-secure 复测，不拨 DC', () => {
    const h = makeCoordinator();
    h.coordinator.scanPeers();
    expect(h.wsDials).toEqual([PEER]);
    expect(h.dcDials).toEqual([]);
    h.coordinator.dispose();
  });

  test('DC 重掷 / 升级在途时跳过', () => {
    const inflight = makeCoordinator({ dcInflight: true });
    inflight.coordinator.scanPeers();
    expect(inflight.wsDials).toEqual([]);
    inflight.coordinator.dispose();
    const upgrading = makeCoordinator({ upgrading: true });
    upgrading.coordinator.scanPeers();
    expect(upgrading.wsDials).toEqual([]);
    upgrading.coordinator.dispose();
  });
});
