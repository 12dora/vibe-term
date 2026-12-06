import type { DataChannelLike } from './native';

/**
 * DataChannelLink 这一代传输是否已经收到过 liveness pong（按对端记最新一代，诊断用）。
 * 路径是否已证明以 DataChannelLink 实例的 `proven` 为准，不读这里。
 */
type ProofRow = {
  generation: number;
  proven: boolean;
};

const rows = new Map<string, ProofRow>();
const ownedChannels = new WeakSet<DataChannelLike>();

export function ownDataChannelLink(channel: DataChannelLike): void {
  ownedChannels.add(channel);
}

export function dataChannelLinkOwns(channel: DataChannelLike): boolean {
  return ownedChannels.has(channel);
}

export function beginDcLinkProof(peer: string): number {
  const generation = (rows.get(peer)?.generation ?? 0) + 1;
  rows.set(peer, { generation, proven: false });
  return generation;
}

/** 只标记 beginDcLinkProof 开启的那一代。没有对应一代时忽略。 */
export function markDcLinkProof(peer: string, generation: number): void {
  const row = rows.get(peer);
  if (!row || row.proven || row.generation !== generation) return;
  row.proven = true;
}

export function resetDcLinkProofForTests(): void {
  rows.clear();
}
