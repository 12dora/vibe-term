import type { LinkSession } from '@vibeterm/shared/link';
import { peerKnownRelayOnline, settleDialWithRelay } from './peer-dial-plan';
import { raceForegroundDial } from './peer-dial-race';
import { finishDirectAttemptRecord, gateDcDial } from './peer-dialer-dc-gate';
import { relayPathRegister } from './peer-dialer-probe';
import { openPeerRelaySession } from './peer-dialer-relay';
import type { PeerDialerDeps } from './peer-dialer-types';
import {
  type DirectAttemptRecord,
  dcRecentlyFailed,
  emptyDirectAttempt,
} from './peer-direct-attempt';
import { type PeerManagerState, throwIfPeerStopped } from './peer-manager-state';
import { allPathsOf } from './peer-paths';
import { quiet } from './peer-ws-race';
import { rtcLog } from './rtc/rtc-log';

export type ForegroundDialHost = {
  state: PeerManagerState;
  deps: PeerDialerDeps;
  rtcAvailable: boolean;
  connectTimeoutMs: number;
  dcCapable: (nodeId: string) => boolean;
  dcSdpApplied: (nodeId: string) => boolean;
  dialDc: (nodeId: string, gen: number, signal: AbortSignal) => Promise<LinkSession | null>;
  dialWs: (
    nodeId: string,
    gen: number,
    signal: AbortSignal,
    attempt: DirectAttemptRecord
  ) => Promise<LinkSession | null>;
  rememberKeys: (session: LinkSession, sendKey?: Uint8Array, recvKey?: Uint8Array) => void;
};

type DcLegNote = { error: unknown; coolingUntil: number | null | undefined };

function dcLeg(host: ForegroundDialHost, nodeId: string, gen: number, skipDc: boolean) {
  const note: DcLegNote = { error: null, coolingUntil: undefined };
  const run = async (signal: AbortSignal): Promise<LinkSession | null> => {
    const gate = gateDcDial({
      peer: nodeId,
      capable: skipDc ? false : host.dcCapable(nodeId),
      peerInitiated: false,
      decision: host.deps.dcBreaker.shouldTry(nodeId),
    });
    if (!gate.allow) {
      note.coolingUntil = gate.coolingUntil;
      return null;
    }
    try {
      return await host.dialDc(nodeId, gen, signal);
    } catch (err) {
      note.error = err;
      throwIfPeerStopped(host.state, nodeId, gen, err);
      return null;
    }
  };
  return { run, note };
}

function startRelay(host: ForegroundDialHost, nodeId: string, gen: number, signal?: AbortSignal) {
  const { state } = host;
  return openPeerRelaySession({
    host: state,
    nodeId,
    gen,
    rememberKeys: host.rememberKeys,
    register: relayPathRegister(state, host.deps),
    signal,
  });
}

/** 前台取链：DC 先起，ws-secure 在 DC 预算后（或 DC 结束时）起跑；已知中继在线时中继并行。 */
export async function dialForeground(
  host: ForegroundDialHost,
  nodeId: string,
  skipDc: boolean
): Promise<LinkSession> {
  const { state } = host;
  const gen = state.generation;
  const signal = state.stopAbort.signal;
  const noLive = !state.live.get(nodeId);
  const attempt = emptyDirectAttempt(state.scheduler.now());
  const dc = dcLeg(host, nodeId, gen, skipDc);
  const wsFirst =
    (noLive && state.lostDirect.has(nodeId)) ||
    dcRecentlyFailed(
      state.lastDirectAttempt.get(nodeId),
      state.scheduler.now(),
      host.deps.dcBreaker.snapshot(nodeId).failures
    );
  const direct = raceForegroundDial<LinkSession>({
    dc: dc.run,
    ws: (wsSignal) => host.dialWs(nodeId, gen, wsSignal, attempt),
    wsFirst,
    signal,
    scheduler: state.scheduler,
    nodeId,
    isTracked: (session) => allPathsOf(state, nodeId).some((row) => row.session === session),
    close: (session, reason) => quiet(() => session.close(reason)),
    log: (event, fields) => rtcLog(event, { peer: nodeId, ...fields }),
    dcSdpApplied: () => host.dcSdpApplied(nodeId),
    connectTimeoutMs: host.connectTimeoutMs,
  }).then((raced) => {
    if (raced.session) return { session: raced.session, pending: null };
    throwIfPeerStopped(state, nodeId, gen);
    return { session: state.live.get(nodeId)?.session ?? null, pending: raced.pending };
  });
  return settleDialWithRelay({
    nodeId,
    raceRelay:
      noLive &&
      peerKnownRelayOnline({
        nodeId,
        relaysFor: (id) => state.relayPresence?.relaysFor(id) ?? [],
        onlineUnion: () => state.relayPresence?.onlineUnion() ?? new Set(),
      }),
    direct,
    startRelay: (sig) => startRelay(host, nodeId, gen, sig),
    onDirectSettled: (settled) =>
      finishDirectAttemptRecord(
        state,
        nodeId,
        attempt,
        settled.session,
        dc.note.error,
        dc.note.coolingUntil,
        host.rtcAvailable
      ),
  });
}
