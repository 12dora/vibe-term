import { describe, expect, test } from 'bun:test';
import { parseMemAvailable, parseVmStatAvailable } from './system-facts';
import {
  cpuUsagePercent,
  measureCpu,
  measureDisk,
  measureMem,
  parseProcStat,
  parsePsCpu,
} from './system-overview-host';

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                1000.
Pages active:                              9000.
Pages inactive:                            2000.
Pages speculative:                          300.
Pages throttled:                              0.
Pages wired down:                          4000.
Pages purgeable:                             40.
"Translation faults":                    123456.
File-backed pages:                         2100.
Anonymous pages:                           8000.
`;

describe('overview cpu usage', () => {
  test('reads busy and total time of the whole machine from /proc/stat', () => {
    const text = 'cpu  100 10 40 800 50 0 0 0 30 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n';
    expect(parseProcStat(text)).toEqual({ busy: 150, total: 1000 });
    expect(parseProcStat('intr 1 2 3')).toBeNull();
    expect(parseProcStat('cpu  1 2 x 4 5')).toBeNull();
  });

  test('is the busy share between two samples', () => {
    expect(cpuUsagePercent({ busy: 10, total: 100 }, { busy: 40, total: 200 })).toBe(30);
    expect(cpuUsagePercent({ busy: 10, total: 100 }, { busy: 10, total: 100 })).toBeNull();
    expect(cpuUsagePercent(null, { busy: 1, total: 2 })).toBeNull();
  });

  test('sums the per-process shares of ps on macOS', () => {
    expect(parsePsCpu('  0.0\n150.0\n 50.0\n', 4)).toBe(50);
    expect(parsePsCpu('900.0\n', 4)).toBe(100);
    expect(parsePsCpu('', 4)).toBeNull();
    expect(parsePsCpu('1,5\n', 4)).toBeNull();
  });

  test('a failing sampler leaves the usage unknown', async () => {
    const failing = async () => {
      throw new Error('unavailable');
    };
    expect((await measureCpu(failing)).usagePercent).toBeNull();
  });

  test('measures this machine', async () => {
    const { count, usagePercent } = await measureCpu();
    expect(count).toBeGreaterThan(0);
    expect(usagePercent).not.toBeNull();
  });
});

describe('overview memory and disk', () => {
  test('parses MemAvailable on Linux', () => {
    const meminfo = 'MemTotal:  16000000 kB\nMemFree:  100 kB\nMemAvailable:    2048 kB\n';
    expect(parseMemAvailable(meminfo)).toBe(2048 * 1024);
    expect(parseMemAvailable('MemTotal: 1 kB\n')).toBeUndefined();
  });

  test('parses vm_stat on macOS as free + file-backed + purgeable', () => {
    expect(parseVmStatAvailable(VM_STAT)).toBe(3140 * 16384);
    expect(parseVmStatAvailable('Pages free: 1.\n')).toBeUndefined();
    expect(parseVmStatAvailable(VM_STAT.replace(/^File-backed.*$/m, ''))).toBeUndefined();
  });

  test('used memory prefers available bytes over free bytes', async () => {
    expect(
      await measureMem(async () => ({ totalBytes: 100, freeBytes: 5, availableBytes: 60 }))
    ).toEqual({ totalBytes: 100, usedBytes: 40 });
    expect(await measureMem(async () => ({ totalBytes: 100, freeBytes: 5 }))).toEqual({
      totalBytes: 100,
      usedBytes: 95,
    });
  });

  test('disk is total minus free, or null', () => {
    expect(measureDisk(() => ({ path: '/home/alice', totalBytes: 10, freeBytes: 4 }))).toEqual({
      totalBytes: 10,
      usedBytes: 6,
    });
    expect(measureDisk(() => null)).toBeNull();
  });
});
