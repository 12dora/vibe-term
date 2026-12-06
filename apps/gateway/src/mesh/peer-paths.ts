import type { PeerManagerState } from './peer-manager-state';
import type { LivePeer } from './peer-reconnect-wake';
import type { PeerTransportKind } from './types';

/** 对端可用于选路的路径：live + standby（不含退役与已收尾的）。 */
export function openPathsOf(state: PeerManagerState, peerId: string): LivePeer[] {
  const out: LivePeer[] = [];
  const live = state.live.get(peerId);
  if (live && !live.finishRetired) out.push(live);
  for (const row of state.standby.get(peerId) ?? []) {
    if (!row.finishRetired) out.push(row);
  }
  return out;
}

/** 含退役中的全部路径：心跳、关停、暂停 / 撤销按它遍历。 */
export function allPathsOf(state: PeerManagerState, peerId: string): LivePeer[] {
  const out = openPathsOf(state, peerId);
  for (const row of state.retiring.get(peerId) ?? []) out.push(row);
  return out;
}

export function peerIdsWithPaths(state: PeerManagerState): string[] {
  const ids = new Set<string>([
    ...state.live.keys(),
    ...state.standby.keys(),
    ...state.retiring.keys(),
  ]);
  return [...ids];
}

export function addStandby(state: PeerManagerState, path: LivePeer): void {
  let set = state.standby.get(path.peerNodeId);
  if (!set) {
    set = new Set();
    state.standby.set(path.peerNodeId, set);
  }
  set.add(path);
  path.role = 'standby';
}

export function removeStandby(state: PeerManagerState, path: LivePeer): boolean {
  const set = state.standby.get(path.peerNodeId);
  if (!set?.delete(path)) return false;
  if (set.size === 0) state.standby.delete(path.peerNodeId);
  return true;
}

/** 从 live / standby 摘下（不碰退役集合）。返回摘下前的角色。 */
export function detachOpenPath(state: PeerManagerState, path: LivePeer): 'live' | 'standby' | null {
  if (state.live.get(path.peerNodeId) === path) {
    state.live.delete(path.peerNodeId);
    return 'live';
  }
  return removeStandby(state, path) ? 'standby' : null;
}

export function isOpenPath(state: PeerManagerState, path: LivePeer): boolean {
  if (path.finishRetired) return false;
  if (state.live.get(path.peerNodeId) === path) return true;
  return state.standby.get(path.peerNodeId)?.has(path) === true;
}

/** 本端仍持有的路径（live / standby / retiring）：入站流与 ctl 照常处理。 */
export function ownsPath(state: PeerManagerState, path: LivePeer): boolean {
  if (isOpenPath(state, path)) return true;
  return path.retiring && state.retiring.get(path.peerNodeId)?.has(path) === true;
}

export function openPathOfTransport(
  state: PeerManagerState,
  peerId: string,
  transport: PeerTransportKind
): LivePeer | null {
  return openPathsOf(state, peerId).find((row) => row.transport === transport) ?? null;
}

export function hasOpenDcPath(state: PeerManagerState, peerId: string): boolean {
  return openPathOfTransport(state, peerId, 'dc') != null;
}

/** 已打开 DC 路径里最高的 ICE epoch；没有 DC 或都没带 epoch 时为 undefined。 */
export function maxOpenDcEpoch(state: PeerManagerState, peerId: string): number | undefined {
  let max: number | undefined;
  for (const row of openPathsOf(state, peerId)) {
    if (row.transport !== 'dc' || row.rtcEpoch === undefined) continue;
    if (max === undefined || row.rtcEpoch > max) max = row.rtcEpoch;
  }
  return max;
}

/** 对端级空闲：任一路径（含退役）上还有用户流就不算空闲。 */
export function peerStreamCount(state: PeerManagerState, peerId: string): number {
  let total = 0;
  for (const row of allPathsOf(state, peerId)) total += row.streams;
  return total;
}

/** 对端是否报过 multi-path：任一路径的 link.hello 带了即认。 */
export function peerMultiPathCapable(state: PeerManagerState, peerId: string): boolean {
  return allPathsOf(state, peerId).some((row) => row.multiPathCapable === true);
}
