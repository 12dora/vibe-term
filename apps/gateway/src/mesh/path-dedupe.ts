import { PATH_DEDUPE_MEASURE_MS, newerDuplicateWins } from './path-policy';
import type { LivePeer } from './peer-reconnect-wake';

/**
 * 同一传输出现两条打开的路径（同时拨号、重掷、重连）时，lifecycle owner 该退役哪一条。
 * 两条都测出评分：新路径快出 margin 才换掉旧的，否则退役新的。
 * 都未测量且两端各拨了一条（同时拨号）：留 owner 发起的那条；同一端拨的两条（如刚建好就重掷）等测量。
 * 新路径迟迟测不出评分：超时退役新的；旧路径测不出评分只在失健康或超时时让位。
 */
export function duplicateLoser(
  paths: readonly LivePeer[],
  selfId: string,
  now: number
): LivePeer | null {
  const byTransport = new Map<string, LivePeer[]>();
  for (const path of paths) {
    const group = byTransport.get(path.transport) ?? [];
    group.push(path);
    byTransport.set(path.transport, group);
  }
  for (const group of byTransport.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.linkSinceAt - b.linkSinceAt);
    const loser = pairLoser(sorted[0] as LivePeer, sorted[1] as LivePeer, selfId, now);
    if (loser) return loser;
  }
  return null;
}

function pairLoser(older: LivePeer, newer: LivePeer, selfId: string, now: number): LivePeer | null {
  const olderScore = older.rtt.score(now);
  const newerScore = newer.rtt.score(now);
  const measureExpired = now - newer.linkSinceAt >= PATH_DEDUPE_MEASURE_MS;
  if (olderScore == null && newerScore == null) {
    const self = selfId.toLowerCase();
    const newerOwn = newer.initiatedBy.toLowerCase() === self;
    const olderOwn = older.initiatedBy.toLowerCase() === self;
    if (newerOwn !== olderOwn) return newerOwn ? older : newer;
    return measureExpired ? newer : null;
  }
  if (olderScore == null) {
    // 旧路径暂时没评分（刚丢过 pong 或样本被窗口挤掉）不等于更差：失健康或长期测不出才让位。
    const olderStale = older.rtt.unhealthy() || now - older.linkSinceAt >= PATH_DEDUPE_MEASURE_MS;
    return olderStale ? older : null;
  }
  if (newerScore == null) return measureExpired ? newer : null;
  return newerDuplicateWins(newerScore, olderScore) ? older : newer;
}
