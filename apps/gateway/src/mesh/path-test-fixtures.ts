import type { LinkSession } from '@vibeterm/shared/link';
import type { MeshRouteMode } from '@vibeterm/shared/net';
import { buildPath } from './peer-live-bind';
import type { PeerManagerState } from './peer-manager-state';
import { addStandby } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import type { PeerTransportKind } from './types';

export const SELF = 'aa'.repeat(16);
export const PEER = 'bb'.repeat(16);

export type PathTestClock = { now: number };

/** 选路单测用的最小状态：只有路径集合、身份与时钟。 */
export function pathTestState(clock: PathTestClock, selfId = SELF): PeerManagerState {
  return {
    identity: { nodeId: selfId },
    live: new Map(),
    standby: new Map(),
    retiring: new Map(),
    peerActivity: new Map(),
    stopped: false,
    scheduler: { now: () => clock.now },
  } as unknown as PeerManagerState;
}

export function fakeSession(): LinkSession {
  return { lastFrameAt: 0 } as unknown as LinkSession;
}

export function addTestPath(
  state: PeerManagerState,
  input: { transport: PeerTransportKind; at: number; peer?: string; initiatedBy?: string }
): LivePeer {
  const peer = input.peer ?? PEER;
  const role = state.live.get(peer) ? 'standby' : 'live';
  const path = buildPath({
    session: fakeSession(),
    peerNodeId: peer,
    transport: input.transport,
    initiatedBy: input.initiatedBy ?? peer,
    gen: 0,
    role,
    now: input.at,
    nextDcAttemptId: () => 'dc:test',
  });
  if (role === 'live') state.live.set(peer, path);
  else addStandby(state, path);
  return path;
}

/** 在 `at` 之前每 5 s 记一个样本，凑够 count 个，让评分成立。 */
export function seedScore(path: LivePeer, ms: number, at: number, count = 3): void {
  for (let i = count - 1; i >= 0; i -= 1) path.rtt.record(ms, at - i * 5_000);
  path.rttMs = path.rtt.score(at);
}

export function modeHolder(initial: MeshRouteMode = 'auto') {
  let mode = initial;
  const subs = new Set<(next: MeshRouteMode) => void>();
  return {
    get: () => mode,
    subscribe: (fn: (next: MeshRouteMode) => void) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    set(next: MeshRouteMode) {
      mode = next;
      for (const fn of subs) fn(next);
    },
  };
}
