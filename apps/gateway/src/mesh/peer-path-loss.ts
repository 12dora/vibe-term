import {
  type UnstableDcBackoff,
  applyRouteCloseCooldown,
  logDcDrop,
  settleEstablishedDcDrop,
} from './peer-dc-proof';
import type { PeerLiveRegistryDeps } from './peer-live-types';
import type { PeerManagerState } from './peer-manager-state';
import { allPathsOf, detachOpenPath, hasOpenDcPath, openPathsOf } from './peer-paths';
import { type LivePeer, isDrainRetireReason } from './peer-reconnect-wake';
import { PEER_RTC_WAKE_COOLDOWN_MS } from './peer-rtc-wake';

export type PathLossHost = {
  state: PeerManagerState;
  deps: PeerLiveRegistryDeps;
  unstableDc: UnstableDcBackoff;
  pathsChanged: (peerId: string, hadOpenDc: boolean) => void;
  /** 被动断光最后一条路径：清对端级定时器。 */
  onPeerGone: (peerId: string) => void;
};

/** 摘下并收尾一条路径；有在途流且是心跳 / 空闲原因时先排空。返回是否是 DC 且应计失败。 */
function closePath(host: PathLossHost, path: LivePeer, reason: string): boolean {
  const { deps } = host;
  logDcDrop(path, reason, host.state.scheduler.now());
  const intentional = applyRouteCloseCooldown(path, reason);
  if (path.streams > 0 && isDrainRetireReason(reason)) deps.retirePeer(path, reason);
  else deps.finishRetire(path, reason);
  return path.transport === 'dc' && !intentional;
}

function settleDcLoss(host: PathLossHost, path: LivePeer, reason: string, counted: boolean): void {
  const { state, deps } = host;
  const peer = path.peerNodeId;
  if (counted) {
    settleEstablishedDcDrop({
      breaker: deps.dcBreaker,
      unstable: host.unstableDc,
      peer,
      reason,
      attemptId: path.dcAttemptId,
      live: path,
      now: state.scheduler.now(),
    });
  } else deps.dcBreaker.noteChannelLost?.(peer, path.dcAttemptId ?? undefined);
  if (hasOpenDcPath(state, peer)) return;
  state.lostDirect.add(peer);
  deps.armDcUpgradeRetry(peer);
}

function coolIncomingWake(host: PathLossHost, peer: string): void {
  const incoming = host.deps.ensureIncomingWakeGate(peer);
  incoming.nextEligibleAt = Math.max(
    incoming.nextEligibleAt,
    host.state.scheduler.now() + PEER_RTC_WAKE_COOLDOWN_MS
  );
}

/** 单条路径失效。live 失效时立即在剩下的路径里改选；standby 失效只通知。 */
export function losePath(host: PathLossHost, path: LivePeer, reason: string): void {
  const { state, deps } = host;
  const peer = path.peerNodeId;
  if (path.finishRetired) {
    // 退役收尾关掉的最后一条路径：对端级定时器同样要清。
    if (allPathsOf(state, peer).length === 0) host.onPeerGone(peer);
    return;
  }
  const hadOpenDc = hasOpenDcPath(state, peer);
  const role = detachOpenPath(state, path);
  if (role === null) {
    if (path.retiring) deps.finishRetire(path, reason);
  } else {
    const counted = closePath(host, path, reason);
    if (role === 'live') {
      coolIncomingWake(host, peer);
      deps.evaluate(peer, path);
    } else host.pathsChanged(peer, hadOpenDc);
    if (path.transport === 'dc' && !state.stopped) settleDcLoss(host, path, reason, counted);
  }
  if (allPathsOf(state, peer).length === 0) host.onPeerGone(peer);
}

/** 整对端拆链（空闲 / 撤销 / 暂停 / 停机）：先拆 standby 再拆 live，不触发改选。 */
export function dropAllPaths(host: PathLossHost, peer: string, reason: string): void {
  const { state, deps } = host;
  const terminal = state.stopped || reason === 'revoked' || reason === 'paused';
  const live = state.live.get(peer);
  const rows = openPathsOf(state, peer).filter((row) => row !== live);
  if (live) rows.push(live);
  for (const row of rows) {
    detachOpenPath(state, row);
    const counted = closePath(host, row, reason);
    if (row.transport === 'dc' && !terminal && counted) {
      settleEstablishedDcDrop({
        breaker: deps.dcBreaker,
        unstable: host.unstableDc,
        peer,
        reason,
        attemptId: row.dcAttemptId,
        live: row,
        now: state.scheduler.now(),
      });
    }
  }
  if (rows.length > 0) coolIncomingWake(host, peer);
  if (terminal) {
    deps.cancelDcUpgradeRetry(peer);
    state.lostDirect.delete(peer);
    if (reason !== 'stopped') deps.dcBreaker.reset(peer);
  }
  deps.notifyTransport(peer);
  if (allPathsOf(state, peer).length === 0) deps.forgetPeer?.(peer);
}
