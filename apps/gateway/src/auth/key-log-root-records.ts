import type { KeyLogType } from '@vibeterm/shared/auth';

export const ROOT_ROTATION_RECORD_TYPES = [
  'rotate-root',
  'rotate-root-keep',
  'reset-root',
] as const satisfies readonly KeyLogType[];

export type RootRotationRecordType = (typeof ROOT_ROTATION_RECORD_TYPES)[number];

const ROOT_ROTATION_RECORD_TYPE_SET: ReadonlySet<string> = new Set<string>(
  ROOT_ROTATION_RECORD_TYPES
);

export function isRootRotationRecordType(type: string): type is RootRotationRecordType {
  return ROOT_ROTATION_RECORD_TYPE_SET.has(type);
}
