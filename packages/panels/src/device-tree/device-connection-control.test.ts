import { describe, expect, test } from 'bun:test';
import type { DeviceConnectionStatus } from '../device-connection';
import { deviceStatusDotClass } from './device-connection-control';

const allStatuses: DeviceConnectionStatus[] = [
  'connected',
  'connecting',
  'disconnected',
  'reconnecting',
  'error',
];

describe('deviceStatusDotClass', () => {
  test('connected uses the success colour', () => {
    expect(deviceStatusDotClass('connected')).toBe('bg-success-fill');
  });

  test('disconnected is muted', () => {
    expect(deviceStatusDotClass('disconnected')).toBe('bg-muted-foreground/50');
  });

  test('transient and error states use the warning colour', () => {
    for (const status of ['connecting', 'reconnecting', 'error'] as const) {
      expect(deviceStatusDotClass(status)).toBe('bg-warning-fill');
    }
  });

  test('every status maps to a class', () => {
    for (const status of allStatuses) {
      expect(deviceStatusDotClass(status)).toMatch(/^bg-/);
    }
  });
});
