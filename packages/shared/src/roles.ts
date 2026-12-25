export type VibeTermRoleName = 'standalone' | 'node' | 'relay' | 'relay,node';

export type VibeTermRelayRoleName = 'relay' | 'relay,node';

export type VibeTermRoles = { node: boolean; relay: boolean };

export const VIBETERM_ROLE_NAMES: readonly VibeTermRoleName[] = [
  'standalone',
  'node',
  'relay',
  'relay,node',
];

export function isVibeTermRoleName(value: string): value is VibeTermRoleName {
  return (VIBETERM_ROLE_NAMES as readonly string[]).includes(value);
}

export function isRelayRoleName(value: unknown): value is VibeTermRelayRoleName {
  return value === 'relay' || value === 'relay,node';
}

/** `hub,node` 已删除：去空白后映射为 `node`（`legacy: true`）；其余 trim 后原样返回。 */
export function normalizeLegacyRoleName(raw: string): { name: string; legacy: boolean } {
  const name = raw.trim();
  if (name.replace(/\s+/g, '') === 'hub,node') return { name: 'node', legacy: true };
  return { name, legacy: false };
}

export function rolesFromName(name: VibeTermRoleName): VibeTermRoles {
  if (name === 'node') return { node: true, relay: false };
  if (name === 'relay') return { node: false, relay: true };
  if (name === 'relay,node') return { node: true, relay: true };
  return { node: false, relay: false };
}

export function isStandaloneRoles(roles: VibeTermRoles): boolean {
  return !roles.node && !roles.relay;
}

export function roleNameFromFlags(roles: VibeTermRoles): VibeTermRoleName {
  if (roles.relay) return roles.node ? 'relay,node' : 'relay';
  if (roles.node) return 'node';
  return 'standalone';
}

const ROLE_ERROR = 'VIBETERM_ROLES must be one of standalone | node | relay | relay,node';

let warnedLegacyHubNode = false;

/** 解析单个角色名（含 CLI `--role`）：只有 `undefined` 取默认值，空串视为非法。 */
export function parseVibeTermRoleName(raw: string | undefined): VibeTermRoleName {
  const { name, legacy } = normalizeLegacyRoleName(raw ?? 'standalone');
  if (legacy && !warnedLegacyHubNode) {
    warnedLegacyHubNode = true;
    console.warn('[roles] VIBETERM_ROLES=hub,node is no longer supported; running as node');
  }
  if (!isVibeTermRoleName(name)) {
    throw new Error(ROLE_ERROR);
  }
  return name;
}

/** 解析 `VIBETERM_ROLES`：未设置、空串、纯空白一律是 standalone。 */
export function parseVibeTermRoles(raw: string | undefined): VibeTermRoles {
  return rolesFromName(parseVibeTermRoleName(raw?.trim() ? raw : undefined));
}

/** 纯 `relay`（不带 node）：无用户、无设备、无前端与网关应用面，也不拉起即时通讯轮询。 */
export function isRelayOnly(roles: VibeTermRoles): boolean {
  return roles.relay && !roles.node;
}

/** 是否承载网关应用面（`/api/*`、`/ws`、exec、`/n/*`、前端）。 */
export function servesGatewayApp(roles: VibeTermRoles): boolean {
  return !isRelayOnly(roles);
}
