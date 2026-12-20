import {
  MESH_DIRECT_LINK_TRANSPORTS,
  MESH_NODE_TRANSPORTS,
  type MeshDirectLinkTransport,
  isMeshDirectLinkTransport,
} from '@vibeterm/shared';
import type { MeshRouteMode } from '@vibeterm/shared/net';
import type { PeerTransportKind } from './types';

/**
 * 每对端选路的全部阈值与纯判定。路径 = 一条打开的对端 session（dc / ws-secure / relay）；
 * 评分 = 该路径近 60 s ctl ping RTT 的中位数，三种传输同口径可比。
 */
export const PATH_RTT_WINDOW_MS = 60_000;
export const PATH_RTT_MAX_SAMPLES = 12;
export const PATH_RTT_MIN_SAMPLES = 3;
/** 连续这么多个 ping 槽没收到 pong 记为 unhealthy：立即让出 live，不等 streak。 */
export const PATH_UNHEALTHY_MISSED_SLOTS = 2;

export const PATH_SWITCH_MARGIN_MIN_MS = 5;
export const PATH_SWITCH_MARGIN_RATIO = 0.05;
export const PATH_SWITCH_MIN_WINS = 3;
export const PATH_SWITCH_MIN_SPAN_MS = 15_000;
export const PATH_LIVE_DWELL_MS = 30_000;

/** live 评分低于此值视为局域网级，不再维持 standby；高于 EXIT 才恢复（滞回）。 */
export const PATH_LAN_CLASS_ENTER_MS = 15;
export const PATH_LAN_CLASS_EXIT_MS = 25;

/** 旧对端在这条路径上 RST pending-measure / parked：暂停使用这么久。 */
export const PATH_REFUSED_MS = 20_000;

/** 同传输重复路径里较新那条迟迟测不出评分：到期由 lifecycle owner 退役。 */
export const PATH_DEDUPE_MEASURE_MS = 60_000;

/** 后台补路径失败后的同传输退避。 */
export const PATH_DIAL_BACKOFF_MS = 10_000;
export const PATH_DIAL_BACKOFF_CAP_MS = 5 * 60 * 1000;
export const PATH_DIAL_MAX_INFLIGHT = 4;

/** 同传输最佳评分记忆：重掷触发用，只与同传输比较（阈值见 dc-reroll-policy）。 */
export const PATH_BEST_WINDOW_MS = 30 * 60 * 1000;

/** link.hello 能力位：本端维护多条并行路径，standby 照常派发入站流。 */
export const MULTI_PATH_CAP = 'multi-path';

/** 只做平局裁决：评分相同或都未测量时 dc > ws-secure > relay。 */
const TIE_BREAK_RANK: Record<PeerTransportKind, number> = {
  dc: 3,
  'ws-secure': 2,
  relay: 1,
};

/** 传输的固定次序（dc > ws-secure > relay），初选同档内裁决用。 */
export function transportRank(transport: PeerTransportKind): number {
  return TIE_BREAK_RANK[transport];
}

export type PathScoreView = {
  transport: PeerTransportKind;
  score: number | null;
};

export function pathSwitchMarginMs(liveScore: number): number {
  return Math.max(PATH_SWITCH_MARGIN_MIN_MS, PATH_SWITCH_MARGIN_RATIO * liveScore);
}

/** 候选这一轮是否胜出：两边都已测量，且候选快出 margin。 */
export function candidateBeatsLive(candidate: number | null, live: number | null): boolean {
  if (candidate == null || live == null) return false;
  return candidate + pathSwitchMarginMs(live) < live;
}

/** 无 live 时的安装顺序：已测量按评分升序，未测量排后，平局按传输裁决。 */
export function comparePathsForInstall(a: PathScoreView, b: PathScoreView): number {
  if (a.score != null && b.score != null && a.score !== b.score) return a.score - b.score;
  if (a.score != null && b.score == null) return -1;
  if (a.score == null && b.score != null) return 1;
  return TIE_BREAK_RANK[b.transport] - TIE_BREAK_RANK[a.transport];
}

export function isDirectTransport(
  transport: PeerTransportKind
): transport is MeshDirectLinkTransport {
  return isMeshDirectLinkTransport(transport);
}

/** 模式即资格：relay 只认中继；direct 下中继只在没有直连路径时兜底；auto 全认。 */
export function transportEligibleForMode(
  mode: MeshRouteMode,
  transport: PeerTransportKind,
  hasDirectPath: boolean
): boolean {
  if (mode === 'relay') return transport === 'relay';
  if (mode === 'direct' && transport === 'relay') return !hasDirectPath;
  return true;
}

/** 后台维护时允许拨的传输。direct 模式在已有直连时不拨中继。 */
export function transportsToMaintain(
  mode: MeshRouteMode,
  hasDirectPath: boolean
): PeerTransportKind[] {
  if (mode === 'relay') return ['relay'];
  if (mode === 'direct') {
    return hasDirectPath ? [...MESH_DIRECT_LINK_TRANSPORTS] : [...MESH_NODE_TRANSPORTS];
  }
  return [...MESH_NODE_TRANSPORTS];
}

/** 局域网级判定带滞回：prev=true 时要升到 EXIT 以上才解除。 */
export function nextLanClass(prev: boolean, liveScore: number | null): boolean {
  if (liveScore == null) return prev;
  if (prev) return liveScore <= PATH_LAN_CLASS_EXIT_MS;
  return liveScore < PATH_LAN_CLASS_ENTER_MS;
}

/** 同传输重复路径：两条都测出评分后，新路径要快出 margin 才替换旧路径。 */
export function newerDuplicateWins(newer: number | null, older: number | null): boolean {
  return candidateBeatsLive(newer, older);
}

export function pathDialBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  const exp = Math.min(failures - 1, 16);
  return Math.min(PATH_DIAL_BACKOFF_MS * 2 ** exp, PATH_DIAL_BACKOFF_CAP_MS);
}

export function lifecycleOwner(selfId: string, peerId: string): boolean {
  return selfId.toLowerCase() < peerId.toLowerCase();
}
