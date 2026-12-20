export const SELF_NODE_ALIASES: ReadonlySet<string> = new Set(['self', 'local', 'entry', '.']);

export function isSelfAlias(ref: string): boolean {
  return SELF_NODE_ALIASES.has(ref.trim().toLowerCase());
}
