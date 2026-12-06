import type { MeshNode } from '@vibeterm/shared';

/** `nodes show` 的 paths 行：`transport/rttMs`，live 标 `*`，未测量为 `-`。 */
export function formatNodePaths(node: Pick<MeshNode, 'paths'>): string {
  const paths = node.paths ?? [];
  if (paths.length === 0) return '-';
  return paths
    .map((path) => `${path.transport}/${path.rttMs ?? '-'}${path.live ? '*' : ''}`)
    .join('  ');
}
