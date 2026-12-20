export const POP_REQUIRED = 'POP_REQUIRED';
export const POP_INVALID = 'POP_INVALID';
export type PopFailureCode = typeof POP_REQUIRED | typeof POP_INVALID;

export function isPopFailureCode(value: unknown): value is PopFailureCode {
  return value === POP_REQUIRED || value === POP_INVALID;
}
