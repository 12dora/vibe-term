import { describe, expect, test } from 'bun:test';
import { RELAY_LIMITS_BOUNDS, RELAY_PASSWORD_MIN_LENGTH, RELAY_QUOTA_LIMITS } from './limits';

describe('relay 硬上限', () => {
  test('线上值保持不变', () => {
    expect(RELAY_QUOTA_LIMITS).toEqual({
      maxNodes: 256,
      maxStreams: 65_536,
      bandwidthBytesPerSec: 10 * 1024 * 1024 * 1024,
      maxFileBytes: 1024 * 1024 * 1024 * 1024,
    });
    expect(RELAY_LIMITS_BOUNDS).toEqual({
      maxTenants: 65_536,
      totalBandwidthBytesPerSec: 10 * 1024 * 1024 * 1024,
    });
    expect(RELAY_PASSWORD_MIN_LENGTH).toBe(8);
  });
});
