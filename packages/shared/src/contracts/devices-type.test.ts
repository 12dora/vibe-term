import { describe, expect, test } from 'bun:test';
import { DEVICE_TYPES, isDeviceType } from './devices';

describe('DeviceType 取值', () => {
  test('取值固定为 local / ssh', () => {
    expect([...DEVICE_TYPES]).toEqual(['local', 'ssh']);
  });

  test('isDeviceType 只认已知取值', () => {
    expect(isDeviceType('local')).toBe(true);
    expect(isDeviceType('ssh')).toBe(true);
    for (const bad of ['', 'SSH', 'remote', null, undefined, 1]) {
      expect(isDeviceType(bad)).toBe(false);
    }
  });
});
