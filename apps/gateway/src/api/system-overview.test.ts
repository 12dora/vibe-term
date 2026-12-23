import { describe, expect, spyOn, test } from 'bun:test';
import { tokenScopeAllows } from '../auth/token-scope';
import { handleSystemApiRequest } from './system';
import { type SystemOverviewDeps, createSystemOverviewReader } from './system-overview';

function fakeDeps(overrides: Partial<SystemOverviewDeps> = {}) {
  const counts = { collected: 0 };
  const deps: SystemOverviewDeps = {
    cpu: async () => {
      counts.collected += 1;
      return { count: 4, usagePercent: 12 };
    },
    mem: async () => ({ totalBytes: 100, usedBytes: 40 }),
    disk: () => null,
    listDevices: () => [
      { id: 'b', type: 'ssh' },
      { id: 'a', type: 'local' },
    ],
    windows: async () => [],
    ...overrides,
  };
  return { deps, counts };
}

describe('system overview', () => {
  test('keeps the device list order', async () => {
    const overview = await createSystemOverviewReader(fakeDeps().deps)();
    expect(overview.devices.map((device) => device.deviceId)).toEqual(['b', 'a']);
    expect(overview.os).toBe(process.platform);
    expect(overview.disk).toBeNull();
  });

  test('shares one collection in flight and caches it for 5 seconds', async () => {
    let clock = 1000;
    const { deps, counts } = fakeDeps();
    const read = createSystemOverviewReader(deps, () => clock);
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toBe(second);
    clock += 4999;
    expect(await read()).toBe(first);
    expect(counts.collected).toBe(1);
    clock += 1;
    await read();
    expect(counts.collected).toBe(2);
  });

  test('a failing part only empties that part', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const broken = fakeDeps({
        windows: async (device) => {
          if (device.id === 'b') throw new Error('boom');
          return [];
        },
      });
      const overview = await createSystemOverviewReader(broken.deps)();
      expect(overview.devices).toEqual([
        { deviceId: 'b', windows: null },
        { deviceId: 'a', windows: [] },
      ]);
      const noDevices = fakeDeps({
        listDevices: () => {
          throw new Error('db');
        },
      });
      expect((await createSystemOverviewReader(noDevices.deps)()).devices).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test('is served on the system route and closed to access tokens', async () => {
    // 单独跑时库里没有表，设备列表会走失败分支并告警。
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const res = await handleSystemApiRequest(
      new Request('http://localhost/api/system/overview'),
      '/api/system/overview'
    );
    warn.mockRestore();
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as { cpu: { count: number }; devices: unknown[] };
    expect(body.cpu.count).toBeGreaterThan(0);
    expect(Array.isArray(body.devices)).toBe(true);
    expect(tokenScopeAllows('GET', '/api/system/overview', ['exec', 'files', 'forward'])).toBe(
      false
    );
  });
});
