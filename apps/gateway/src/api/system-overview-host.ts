import { readFileSync } from 'node:fs';
import { cpus, uptime } from 'node:os';
import type { SystemOverview } from '@vibeterm/shared';
import { collectMem, homeDisk } from './system-facts';
import { runBounded } from './system-overview-exec';

const CPU_SAMPLE_GAP_MS = 200;

export interface CpuTimes {
  busy: number;
  total: number;
}

/** `/proc/stat` 首行：user nice system idle iowait irq softirq steal（guest 已计入 user）。 */
export function parseProcStat(text: string): CpuTimes | null {
  const fields = /^cpu\s+(.+)$/m.exec(text)?.[1]?.trim().split(/\s+/).slice(0, 8).map(Number);
  if (!fields || fields.length < 5 || fields.some((value) => !Number.isFinite(value))) return null;
  const total = fields.reduce((sum, value) => sum + value, 0);
  return { busy: total - (fields[3] ?? 0) - (fields[4] ?? 0), total };
}

export function cpuUsagePercent(before: CpuTimes | null, after: CpuTimes | null): number | null {
  if (!before || !after || after.total <= before.total) return null;
  return clampPercent(((after.busy - before.busy) / (after.total - before.total)) * 100);
}

/** `ps -A -o %cpu=`：每行是一个进程占单核的百分比，求和后按核数折成整机占用。 */
export function parsePsCpu(output: string, count: number): number | null {
  const values = output.split('\n').flatMap((line) => (line.trim() ? [Number(line)] : []));
  if (values.length === 0 || count <= 0 || values.some((value) => !Number.isFinite(value))) {
    return null;
  }
  return clampPercent(values.reduce((sum, value) => sum + value, 0) / count);
}

function clampPercent(percent: number): number {
  return Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10;
}

// 不用 os.cpus() 的时间：Bun 会缓存它，短间隔内两次采样没有变化。
async function sampleCpuUsage(count: number): Promise<number | null> {
  if (process.platform === 'darwin') {
    const result = await runBounded(['/bin/ps', '-A', '-o', '%cpu='], {
      env: { ...process.env, LC_ALL: 'C' },
    });
    return result?.exitCode === 0 ? parsePsCpu(result.stdout, count) : null;
  }
  const read = () => parseProcStat(readFileSync('/proc/stat', 'utf8'));
  const before = read();
  await Bun.sleep(CPU_SAMPLE_GAP_MS);
  return cpuUsagePercent(before, read());
}

export async function measureCpu(sample = sampleCpuUsage): Promise<SystemOverview['cpu']> {
  const count = cpus().length;
  return { count, usagePercent: await sample(count).catch(() => null) };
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
