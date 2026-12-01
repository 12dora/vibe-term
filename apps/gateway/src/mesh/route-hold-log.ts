import { logLine } from './mesh-log';
import type { LivePeer } from './peer-reconnect-wake';
import { formatRouteSwitch } from './route-degrade-record';
import { type DirectCandidate, fmtMs, maxSample } from './route-hold-candidate';

const TAG = '[mesh][peer]';

function logRecheck(candidate: DirectCandidate, dcMs: number | null, result: string): void {
  logLine(
    TAG,
    `direct_recheck peer=${candidate.peerId} from=${candidate.fromTransport} to=${candidate.transport} dc_ms=${fmtMs(dcMs)} ws_ms=${fmtMs(maxSample(candidate))} result=${result}`
  );
}

export function logCandidateInstalled(
  candidate: DirectCandidate,
  directMs: number | null,
  refMs: number | null,
  switched: boolean
): void {
  if (candidate.kind === 'recheck' && candidate.fromTransport === 'dc') {
    logRecheck(candidate, refMs, 'install');
    return;
  }
  if (candidate.kind === 'promote' || candidate.kind === 'promote-ws') {
    logLine(
      TAG,
      `dc_promote_accept peer=${candidate.peerId} dc_ms=${fmtMs(directMs)} live_ms=${fmtMs(refMs)} live=${candidate.fromTransport}`
    );
    return;
  }
  if ((candidate.kind !== 'degraded' && candidate.kind !== 'recheck') || !switched) return;
  if (candidate.fromTransport === candidate.transport) return;
  logLine(
    TAG,
    formatRouteSwitch({
      peer: candidate.peerId,
      from: candidate.fromTransport,
      to: candidate.transport,
      directMs,
      relayMs: refMs,
      refKey:
        candidate.versusDirect && candidate.fromTransport !== 'relay' ? 'live_ms' : 'relay_ms',
    })
  );
}

export function logPromoteReject(
  candidate: DirectCandidate,
  directMs: number | null,
  refMs: number | null,
  backoffMs: number
): void {
  logLine(
    TAG,
    `dc_promote_reject peer=${candidate.peerId} dc_ms=${fmtMs(directMs)} live_ms=${fmtMs(refMs)} live=${candidate.fromTransport} backoff_ms=${backoffMs}`
  );
}

export function logRecheckReject(candidate: DirectCandidate, refMs: number | null): void {
  logRecheck(candidate, refMs, 'reject');
}

export function logCandidateRejectVsLive(
  candidate: DirectCandidate,
  directMs: number | null,
  live: LivePeer
): void {
  logLine(
    TAG,
    `direct_candidate_reject peer=${candidate.peerId} transport=${candidate.transport} ms=${fmtMs(directMs)} live=${live.transport} live_ms=${fmtMs(live.rttMs)}`
  );
}

/** leader：收到 route-promoted；proof：候选上出现 leader 已装上的帧或用户流；live-lost：本端 live 掉了。 */
export type FollowerInstallVia = 'leader' | 'proof' | 'live-lost';

export function logFollowerInstall(candidate: DirectCandidate, via: FollowerInstallVia): void {
  logLine(
    TAG,
    `direct_follower_install peer=${candidate.peerId} kind=${candidate.kind} transport=${candidate.transport} via=${via}`
  );
}
