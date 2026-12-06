import {
  PATH_RTT_MAX_SAMPLES,
  PATH_RTT_MIN_SAMPLES,
  PATH_RTT_WINDOW_MS,
  PATH_UNHEALTHY_MISSED_SLOTS,
} from './path-policy';

type Sample = { at: number; ms: number };

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

/**
 * 单条路径的 RTT 估计：近 60 s 内最多 12 个 ping 样本取中位数，少于 3 个为未测量（null）。
 * ping 槽：发出的 ping 在下一个槽之前没有 pong 就记一次 miss，与入站数据帧无关。
 */
export class PathRtt {
  private readonly samples: Sample[] = [];
  private outstanding = false;
  private pendingSentAt: number | null = null;
  private consecutiveMissed = 0;

  /**
   * `echoedSentAt`：pong 回显的发送时刻。迟到的旧槽 pong 照样记样本，但不清掉新槽的待答状态。
   */
  record(ms: number, now: number, echoedSentAt?: number): void {
    const answersCurrent =
      echoedSentAt == null || this.pendingSentAt == null || echoedSentAt >= this.pendingSentAt;
    if (answersCurrent) {
      this.outstanding = false;
      this.consecutiveMissed = 0;
    }
    this.samples.push({ at: now, ms: Math.max(0, Math.round(ms)) });
    while (this.samples.length > PATH_RTT_MAX_SAMPLES) this.samples.shift();
    this.prune(now);
  }

  /** 新的 ping 槽：上一个 ping 未答即 miss。返回本槽是否计了 miss。 */
  beginSlot(sentAt?: number): boolean {
    const missed = this.outstanding;
    if (missed) this.consecutiveMissed += 1;
    this.outstanding = true;
    this.pendingSentAt = sentAt ?? null;
    return missed;
  }

  score(now: number): number | null {
    this.prune(now);
    if (this.samples.length < PATH_RTT_MIN_SAMPLES) return null;
    return medianOf(this.samples.map((s) => s.ms));
  }

  /** 不足 3 个样本时的临时评分（已有样本的中位数）：只用于 live 尚未测出评分时的初选。 */
  provisionalScore(now: number): number | null {
    this.prune(now);
    if (this.samples.length === 0) return null;
    return medianOf(this.samples.map((s) => s.ms));
  }

  sampleCount(now: number): number {
    this.prune(now);
    return this.samples.length;
  }

  unhealthy(): boolean {
    return this.consecutiveMissed >= PATH_UNHEALTHY_MISSED_SLOTS;
  }

  missedSlots(): number {
    return this.consecutiveMissed;
  }

  private prune(now: number): void {
    const cutoff = now - PATH_RTT_WINDOW_MS;
    while (this.samples.length > 0 && (this.samples[0]?.at ?? 0) < cutoff) this.samples.shift();
  }
}

/** 每对端每传输近 30 min 的最佳评分（中位数口径），只与同传输比较。 */
export class PathBestScores {
  private readonly rows = new Map<string, Map<string, Sample>>();

  constructor(private readonly windowMs: number) {}

  note(peer: string, transport: string, score: number, now: number): void {
    let byTransport = this.rows.get(peer);
    if (!byTransport) {
      byTransport = new Map();
      this.rows.set(peer, byTransport);
    }
    const prev = byTransport.get(transport);
    if (!prev || now - prev.at > this.windowMs || score <= prev.ms) {
      byTransport.set(transport, { at: now, ms: score });
    }
  }

  best(peer: string, transport: string, now: number): number | null {
    const row = this.rows.get(peer)?.get(transport);
    if (!row || now - row.at > this.windowMs) return null;
    return row.ms;
  }

  forget(peer: string): void {
    this.rows.delete(peer);
  }
}
