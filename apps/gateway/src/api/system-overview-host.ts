import { cpus, uptime } from 'node:os';
import type { SystemOverview } from '@vibeterm/shared';
import { collectMem, homeDisk } from './system-facts';

const CPU_SAMPLE_GAP_MS = 200;

type CpuSample = ReadonlyArray<{ times: Record<string, number> }>;

/** 两次 os.cpus() 采样之差换算整机占用率；时间没有前进或核数变了时测不出。 */
export function cpuUsagePercent(before: CpuSample, after: CpuSample): number | null {
  if (before.length === 0 || before.length !== after.length) return null;
  const total = sumTimes(after) - sumTimes(before);
  if (total <= 0) return null;
  const idle = sumIdle(after) - sumIdle(before);
  const percent = (1 - idle / total) * 100;
  return Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10;
}

function sumTimes(sample: CpuSample): number {
  return sample.reduce(
    (sum, cpu) => sum + Object.values(cpu.times).reduce((part, value) => part + value, 0),
    0
  );
}

function sumIdle(sample: CpuSample): number {
  return sample.reduce((sum, cpu) => sum + (cpu.times.idle ?? 0), 0);
}

export async function measureCpu(
  read: () => CpuSample = cpus,
  gapMs = CPU_SAMPLE_GAP_MS
): Promise<SystemOverview['cpu']> {
  let count = 0;
  try {
    const before = read();
    count = before.length;
    await Bun.sleep(gapMs);
    return { count, usagePercent: cpuUsagePercent(before, read()) };
  } catch {
    return { count, usagePercent: null };
  }
}

export async function measureMem(read = collectMem): Promise<SystemOverview['mem']> {
  const mem = await read();
  const available = mem.availableBytes ?? mem.freeBytes;
  return { totalBytes: mem.totalBytes, usedBytes: Math.max(0, mem.totalBytes - available) };
}

export function measureDisk(read = homeDisk): SystemOverview['disk'] {
  const disk = read();
  if (!disk) return null;
  return { totalBytes: disk.totalBytes, usedBytes: Math.max(0, disk.totalBytes - disk.freeBytes) };
}

export function uptimeSeconds(): number {
  try {
    return Math.floor(uptime());
  } catch {
    return 0;
  }
}
