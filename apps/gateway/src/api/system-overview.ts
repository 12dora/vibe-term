import type { SystemOverview, SystemOverviewDevice } from '@vibeterm/shared';
import { getAllDevices } from '../db/devices';
import { json } from './http';
import { measureCpu, measureDisk, measureMem, uptimeSeconds } from './system-overview-host';
import { type OverviewWindowDevice, collectDeviceWindows } from './system-overview-windows';

const CACHE_TTL_MS = 5000;

export interface SystemOverviewDeps {
  cpu: () => Promise<SystemOverview['cpu']>;
  mem: () => Promise<SystemOverview['mem']>;
  disk: () => SystemOverview['disk'];
  listDevices: () => OverviewWindowDevice[];
  windows: (device: OverviewWindowDevice) => Promise<SystemOverviewDevice['windows']>;
}

const liveDeps: SystemOverviewDeps = {
  cpu: measureCpu,
  mem: measureMem,
  disk: measureDisk,
  listDevices: getAllDevices,
  windows: collectDeviceWindows,
};

async function collectDevices(deps: SystemOverviewDeps): Promise<SystemOverviewDevice[]> {
  let devices: OverviewWindowDevice[];
  try {
    devices = deps.listDevices();
  } catch (error) {
    console.warn('[overview] failed to list devices:', error);
    return [];
  }
  return Promise.all(
    devices.map(async (device) => ({
      deviceId: device.id,
      windows: await deps.windows(device).catch((error) => {
        console.warn(`[overview] failed to list windows of ${device.id}:`, error);
        return null;
      }),
    }))
  );
}

async function collectSystemOverview(deps: SystemOverviewDeps): Promise<SystemOverview> {
  const [cpu, mem, devices] = await Promise.all([deps.cpu(), deps.mem(), collectDevices(deps)]);
  return {
    os: process.platform,
    arch: process.arch,
    uptimeSec: uptimeSeconds(),
    cpu,
    mem,
    disk: deps.disk(),
    devices,
  };
}

/** 整份结果单飞并缓存 5 秒：多个浏览器同时打开设备页也只采一次。 */
export function createSystemOverviewReader(
  deps: SystemOverviewDeps = liveDeps,
  now: () => number = Date.now
): () => Promise<SystemOverview> {
  let cached: { at: number; value: SystemOverview } | null = null;
  let pending: Promise<SystemOverview> | null = null;
  return () => {
    if (cached && now() - cached.at < CACHE_TTL_MS) return Promise.resolve(cached.value);
    pending ??= collectSystemOverview(deps)
      .then((value) => {
        cached = { at: now(), value };
        return value;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

const readSystemOverview = createSystemOverviewReader();

export async function handleSystemOverview(): Promise<Response> {
  return json(await readSystemOverview());
}
