/**
 * 对端因 DC 晋升退避（它的 live 是 ws-secure）回的 decline。记下当时本端已有的熔断冷却终点，
 * 本端 live 换了就只撤掉这部分冷却。和真正的熔断 / disabled 拒绝混在一起的不记。
 */
export class PromoteRefusalMarks {
  private readonly priorUntil = new Map<string, number>();

  note(
    peer: string,
    promote: boolean,
    refusalActive: boolean,
    decision: { cooling: boolean; until: number | null }
  ): void {
    if (!promote) {
      this.priorUntil.delete(peer);
      return;
    }
    if (refusalActive) return;
    this.priorUntil.set(peer, decision.cooling ? (decision.until ?? 0) : 0);
  }

  /** 衰减保留了对端拒绝冷却：仍可撤，但不再恢复衰减前的熔断冷却。 */
  zeroPrior(peer: string): void {
    if (this.priorUntil.has(peer)) this.priorUntil.set(peer, 0);
  }

  forget(peer?: string): void {
    if (peer) this.priorUntil.delete(peer);
    else this.priorUntil.clear();
  }

  /** 删掉对端拒绝冷却时一起忘掉标记，避免之后按旧的「之前冷却」恢复或误清别的冷却。 */
  drop(refusals: Map<string, number>, peer: string): boolean {
    this.priorUntil.delete(peer);
    return refusals.delete(peer);
  }

  take(peer: string): number | undefined {
    const prior = this.priorUntil.get(peer);
    this.priorUntil.delete(peer);
    return prior;
  }
}
