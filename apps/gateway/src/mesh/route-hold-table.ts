import type { LinkSession } from '@vibeterm/shared/link';
import type { DirectCandidate, DirectTransport } from './route-hold-candidate';

/** 候选表：每对端按 transport 各存至多一个直连候选。 */
export class CandidateTable {
  protected readonly candidates = new Map<string, Map<DirectTransport, DirectCandidate>>();

  has(peerId: string): boolean {
    return (this.candidates.get(peerId)?.size ?? 0) > 0;
  }

  ids(): string[] {
    return [...this.candidates.keys()];
  }

  protected held(peerId: string): DirectCandidate[] {
    return [...(this.candidates.get(peerId)?.values() ?? [])];
  }

  protected heldOf(peerId: string, transport: DirectTransport): DirectCandidate | undefined {
    return this.candidates.get(peerId)?.get(transport);
  }

  protected isCurrent(candidate: DirectCandidate): boolean {
    return this.heldOf(candidate.peerId, candidate.transport) === candidate;
  }

  protected hasDegraded(peerId: string): boolean {
    return this.held(peerId).some((row) => row.kind === 'degraded');
  }

  protected put(candidate: DirectCandidate): void {
    let byTransport = this.candidates.get(candidate.peerId);
    if (!byTransport) {
      byTransport = new Map();
      this.candidates.set(candidate.peerId, byTransport);
    }
    byTransport.set(candidate.transport, candidate);
  }

  protected findFollower(session: LinkSession): DirectCandidate | null {
    for (const byTransport of this.candidates.values()) {
      for (const candidate of byTransport.values()) {
        if (candidate.session === session && candidate.follower) return candidate;
      }
    }
    return null;
  }

  /** 停掉定时器并从表里摘掉；不关 session。 */
  protected detach(candidate: DirectCandidate): void {
    candidate.pingTimer?.clear();
    candidate.pingTimer = null;
    candidate.abort?.abort();
    candidate.abort = null;
    const byTransport = this.candidates.get(candidate.peerId);
    if (byTransport?.get(candidate.transport) !== candidate) return;
    byTransport.delete(candidate.transport);
    if (byTransport.size === 0) this.candidates.delete(candidate.peerId);
  }
}
