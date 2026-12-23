import { describe, expect, test } from 'bun:test';
import { parseMemAvailable, parseVmStatAvailable } from './system-facts';
import { cpuUsagePercent, measureCpu, measureDisk, measureMem } from './system-overview-host';

const cpu = (user: number, idle: number) => ({
  times: { user, nice: 0, sys: 0, idle, irq: 0 },
});

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                1000.
Pages active:                              9000.
Pages inactive:                            2000.
Pages speculative:                          300.
Pages throttled:                              0.
Pages wired down:                          4000.
Pages purgeable:                             40.
"Translation faults":                    123456.
`;

describe('overview cpu usage', () => {
  test('is the busy share of the time passed on all cores', () => {
    const before = [cpu(100, 100), cpu(100, 100)];
    const after = [cpu(200, 100), cpu(100, 200)];
    expect(cpuUsagePercent(before, after)).toBe(50);
  });

  test('is null when nothing can be measured', () => {
    expect(cpuUsagePercent([], [])).toBeNull();
    expect(cpuUsagePercent([cpu(1, 1)], [cpu(1, 1)])).toBeNull();
    expect(cpuUsagePercent([cpu(1, 1)], [cpu(2, 2), cpu(2, 2)])).toBeNull();
  });

  test('takes two samples and survives a failing reader', async () => {
    const samples = [[cpu(0, 0)], [cpu(25, 75)]];
    expect(await measureCpu(() => samples.shift() ?? [], 1)).toEqual({
      count: 1,
      usagePercent: 25,
    });
    const failing = () => {
      throw new Error('unavailable');
    };
    expect(await measureCpu(failing, 1)).toEqual({ count: 0, usagePercent: null });
  });
});

describe('overview memory and disk', () => {
  test('parses MemAvailable on Linux', () => {
    const meminfo = 'MemTotal:  16000000 kB\nMemFree:  100 kB\nMemAvailable:    2048 kB\n';
    expect(parseMemAvailable(meminfo)).toBe(2048 * 1024);
    expect(parseMemAvailable('MemTotal: 1 kB\n')).toBeUndefined();
  });

  test('parses vm_stat on macOS as free + inactive + speculative + purgeable', () => {
    expect(parseVmStatAvailable(VM_STAT)).toBe(3340 * 16384);
    expect(parseVmStatAvailable('Pages free: 1.\n')).toBeUndefined();
    expect(parseVmStatAvailable(VM_STAT.replace(/^Pages inactive.*$/m, ''))).toBeUndefined();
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
