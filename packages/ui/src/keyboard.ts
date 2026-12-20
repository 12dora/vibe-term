export const ACTIVATION_KEYS = ['Enter', ' '] as const;

export function isActivationKey(key: string): boolean {
  return (ACTIVATION_KEYS as readonly string[]).includes(key);
}
