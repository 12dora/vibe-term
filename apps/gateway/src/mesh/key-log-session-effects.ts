import type { KeyLogEffect } from '@vibeterm/shared/auth';

/** 会带来会话失效的 key log 效果；其余记录类型不必触发 socket 复核或记入吊销审计。 */
export const SESSION_REVOKE_EFFECT_TYPES = [
  'revokeAllSessions',
  'revokeSessionsByCredential',
  'revokeSessionsVia',
] as const satisfies readonly KeyLogEffect['type'][];

export type SessionRevokeEffectType = (typeof SESSION_REVOKE_EFFECT_TYPES)[number];
export type SessionRevokeEffect = Extract<KeyLogEffect, { type: SessionRevokeEffectType }>;

const SESSION_REVOKE_EFFECTS: ReadonlySet<KeyLogEffect['type']> = new Set<KeyLogEffect['type']>(
  SESSION_REVOKE_EFFECT_TYPES
);

export function isSessionRevokeEffect(effect: KeyLogEffect): effect is SessionRevokeEffect {
  return SESSION_REVOKE_EFFECTS.has(effect.type);
}

export function hasSessionRevokeEffect(effects: readonly KeyLogEffect[]): boolean {
  return effects.some(isSessionRevokeEffect);
}
