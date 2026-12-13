import { describe, expect, test } from 'bun:test';
import { TUNNEL_ACCESS_MODES, isTunnelAccessMode } from './tunnel';

describe('TunnelAccessMode 取值', () => {
  test('取值与顺序固定', () => {
    expect([...TUNNEL_ACCESS_MODES]).toEqual(['none', 'login', 'cloudflare']);
  });

  test('isTunnelAccessMode 只认已知取值', () => {
    for (const mode of TUNNEL_ACCESS_MODES) expect(isTunnelAccessMode(mode)).toBe(true);
    for (const bad of ['', 'Login', 'access', null, undefined, 0]) {
      expect(isTunnelAccessMode(bad)).toBe(false);
    }
  });
});
