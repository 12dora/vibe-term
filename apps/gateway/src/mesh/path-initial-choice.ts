import { pathSwitchMarginMs, transportRank } from './path-policy';
import type { LivePeer } from './peer-reconnect-wake';

/** 评分（≥3 样本）优先，不足时用已有样本的中位数作临时评分；没有样本为 null。 */
function initialScore(row: LivePeer, now: number): number | null {
  return row.rtt.score(now) ?? row.rtt.provisionalScore(now);
}

/** 固定全序：rank 降序，再按建链时间升序（先建的在前）。 */
function byRankThenAge(a: LivePeer, b: LivePeer): number {
  return transportRank(b.transport) - transportRank(a.transport) || a.linkSinceAt - b.linkSinceAt;
}

/** 同档集合里按全序挑一条；live 在集合里且 rank 不低于它就留 live。 */
function pickInTier(tier: LivePeer[], live: LivePeer): LivePeer {
  const pick = [...tier].sort(byRankThenAge)[0];
  if (!pick) return live;
  if (tier.includes(live) && transportRank(live.transport) >= transportRank(pick.transport)) {
    return live;
  }
  return pick;
}

/**
 * A16 初选（live 还没有正式评分时每次评估重做）：与全局最低临时分比较，结果只取决于输入，
 * 不随比较顺序变化，所以延迟不变时不会来回换。
 * - 全部路径都还没样本：按 rank 选；
 * - 有样本：以最低临时分 min 为基准，min + margin(min) 以内的有样本路径为同档，档内按 rank 选；
 * - 没样本的路径不参选（等它的第一个 pong，通常 1 RTT）；live 自己还没样本时也先不动，
 *   「谁的 pong 先回」不算更好。
 */
export function initialChoice(live: LivePeer, eligible: LivePeer[], now: number): LivePeer {
  const scored = eligible
    .map((row) => ({ row, score: initialScore(row, now) }))
    .filter((item): item is { row: LivePeer; score: number } => item.score != null);
  if (scored.length === 0) return pickInTier(eligible, live);
  if (initialScore(live, now) == null) return live;
  const min = Math.min(...scored.map((item) => item.score));
  const bound = min + pathSwitchMarginMs(min);
  const tier = scored.filter((item) => item.score <= bound).map((item) => item.row);
  return pickInTier(tier, live);
}
