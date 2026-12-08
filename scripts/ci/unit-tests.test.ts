import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PENDING,
  type RunRecord,
  TARGETS,
  type TestTarget,
  expand,
  expandFiles,
  expandParallel,
  failedUnits,
  mergeRecord,
  needsTestqGrant,
  orderByDuration,
  parseArgs,
  readRecord,
  resolveJobs,
  runUnits,
  testFilesOf,
  testIndex,
  unitsOf,
  writeRecord,
} from './unit-tests';

describe('TARGETS', () => {
  it('includes packages/transfer in the default matrix', () => {
    expect(TARGETS.some((t) => t.dir === 'packages/transfer' && t.args[0] === 'test')).toBe(true);
  });

  it('runs the runner own tests', () => {
    expect(TARGETS.some((t) => t.dir === '.' && t.args[1] === 'scripts/ci')).toBe(true);
  });

  it('indexes every test file under its repo path, root targets without a prefix', () => {
    const index = testIndex(TARGETS);
    expect(index.get('scripts/ci/unit-tests.test.ts')?.args).toEqual(['test', 'scripts/ci']);
    expect(index.get('packages/app/src/index.test.ts')?.dir).toBe('packages/app');
    expect([...index.keys()].some((f) => f.startsWith('apps/fe/tests/'))).toBe(false);
  });
});

describe('parallel expansion', () => {
  it('splits gateway directory groups into one process per test file', () => {
    const units = TARGETS.filter((t) => t.retry).flatMap(expandParallel);
    expect(units.length).toBeGreaterThan(TARGETS.filter((t) => t.retry).length);
    for (const unit of units) {
      expect(unit.retry).toBe(true);
      expect(unit.args).toHaveLength(2);
      expect(unit.args[1]).toMatch(/\.test\.tsx?$/);
    }
  });

  it('splits packages/app and packages/cli per file in parallel mode only', () => {
    for (const dir of ['packages/app', 'packages/cli']) {
      const target = TARGETS.find((t) => t.dir === dir) as TestTarget;
      const units = expandParallel(target);
      expect(units).toHaveLength(testFilesOf(target).length);
      expect(units.every((u) => u.args.length === 2 && u.retry === undefined)).toBe(true);
    }
  });
});

describe('selected files to processes', () => {
  const ci = TARGETS.find((t) => t.args[1] === 'scripts/ci') as TestTarget;
  const gateway = TARGETS.find((t) => t.retry) as TestTarget;
  // 本文件含 mock.module 字样（见下），因此总是被隔离成单独进程。
  const isolated = 'scripts/ci/unit-tests.test.ts';
  const plain = 'scripts/ci/sensitive-content.test.ts';
  const marker = 'mock.module(';

  it('groups plain files into one process and isolates mock.module files', () => {
    expect(marker).toBeTruthy();
    expect(expandFiles(ci, [plain, isolated], false)).toEqual([
      { dir: '.', args: ['test', plain] },
      { dir: '.', args: ['test', isolated] },
    ]);
  });

  it('runs one process per file for split targets in parallel mode, keeping retry', () => {
    const files = testFilesOf(gateway).slice(0, 2);
    const units = unitsOf(
      { target: gateway, reasons: [], files: new Map(files.map((f) => [f, ''])) },
      true
    );
    expect(units).toEqual(files.map((f) => ({ dir: gateway.dir, args: ['test', f], retry: true })));
  });

  it('expands a whole target the same way as the full run', () => {
    expect(unitsOf({ target: ci, reasons: [] }, false)).toEqual(expand(ci));
    expect(unitsOf({ target: gateway, reasons: [] }, true)).toEqual(expandParallel(gateway));
  });
});

describe('options', () => {
  it('parses flags and --jobs in both spellings', () => {
    expect(parseArgs([])).toEqual({ changed: false, failed: false, list: false });
    expect(parseArgs(['--changed', '--list', '--jobs', '8'])).toEqual({
      changed: true,
      failed: false,
      list: true,
      jobs: 8,
    });
    expect(parseArgs(['--failed', '--jobs=3']).jobs).toBe(3);
  });

  it('takes --base in both spellings and implies --changed', () => {
    expect(parseArgs(['--base', 'origin/main'])).toEqual({
      changed: true,
      failed: false,
      list: false,
      base: 'origin/main',
    });
    expect(parseArgs(['--list', '--base=HEAD~2']).base).toBe('HEAD~2');
    expect(() => parseArgs(['--base'])).toThrow();
    expect(() => parseArgs(['--base', '--list'])).toThrow();
    expect(() => parseArgs(['--base', 'x', '--failed'])).toThrow();
  });

  it('rejects bad input', () => {
    expect(() => parseArgs(['--jobs', '0'])).toThrow();
    expect(() => parseArgs(['--jobs'])).toThrow();
    expect(() => parseArgs(['--nope'])).toThrow();
    expect(() => parseArgs(['--changed', '--failed'])).toThrow();
  });

  it('uses --jobs, then the testq grant, then serial', () => {
    const opts = parseArgs([]);
    expect(resolveJobs(parseArgs(['--jobs', '4']), { TESTQ_WORKERS: '9' })).toBe(4);
    expect(resolveJobs(opts, { TESTQ_WORKERS: '9' })).toBe(9);
    expect(resolveJobs(opts, {})).toBe(1);
    expect(resolveJobs(opts, { TESTQ_WORKERS: 'x' })).toBe(1);
  });

  it('asks testq for a grant only without --jobs, outside a grant, with testq installed', () => {
    const opts = parseArgs([]);
    expect(needsTestqGrant(opts, {}, true)).toBe(true);
    expect(needsTestqGrant(opts, {}, false)).toBe(false);
    expect(needsTestqGrant(opts, { TESTQ_WORKERS: '6' }, true)).toBe(false);
    expect(needsTestqGrant(parseArgs(['--jobs', '2']), {}, true)).toBe(false);
  });
});

describe('run record', () => {
  const ok = { dir: 'packages/ui', args: ['test'], exitCode: 0, durationMs: 100 };
  const bad = { dir: 'apps/gateway', args: ['test', 'src/mesh/a.test.ts'], retry: true };
  const record = (results: RunRecord['results']): RunRecord => ({ at: 'now', jobs: 2, results });

  it('selects only the failed units for rerun, keeping their retry flag', () => {
    const got = failedUnits(
      record([ok, { ...bad, exitCode: 1, durationMs: 5 }, { ...ok, dir: 'packages/ws-client' }])
    );
    expect(got).toEqual([bad]);
  });

  it('replaces rerun results and keeps the rest when merging', () => {
    const prev = record([ok, { ...bad, exitCode: 1, durationMs: 5 }]);
    const next = record([{ ...bad, exitCode: 0, durationMs: 7 }]);
    const merged = mergeRecord(prev, next);
    expect(merged.results.map((r) => r.exitCode)).toEqual([0, 0]);
    expect(failedUnits(merged)).toEqual([]);
  });

  it('round-trips through the record file and tolerates a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'unit-record-'));
    try {
      const path = join(dir, 'nested', 'last.json');
      expect(readRecord(path)).toBeUndefined();
      writeRecord(record([ok]), path);
      expect(readRecord(path)?.results).toEqual([ok]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats unfinished units as failed and as unknown duration', () => {
    const unfinished = { dir: 'a', args: ['test'] };
    const known = { dir: 'b', args: ['test'] };
    const prev = record([
      { ...known, exitCode: 0, durationMs: 5 },
      { ...unfinished, exitCode: PENDING, durationMs: 0 },
    ]);
    expect(failedUnits(prev)).toEqual([unfinished]);
    expect(orderByDuration([known, unfinished], prev)).toEqual([unfinished, known]);
  });

  it('schedules the longest previous durations first, unknown units before known', () => {
    const slow = { dir: 'a', args: ['test'] };
    const fast = { dir: 'b', args: ['test'] };
    const fresh = { dir: 'c', args: ['test'] };
    const prev = record([
      { ...fast, exitCode: 0, durationMs: 1 },
      { ...slow, exitCode: 0, durationMs: 9 },
    ]);
    expect(orderByDuration([fast, slow, fresh], prev)).toEqual([fresh, slow, fast]);
  });
});

describe('runUnits', () => {
  // 每次运行往标记文件追加一个字符后失败；tag 区分两个不同的目标。
  const failingUnit = (mark: string, tag = ''): TestTarget => ({
    dir: 'scripts/ci',
    args: [
      '-e',
      `require('node:fs').appendFileSync(${JSON.stringify(mark)}, 'x'); process.exit(1); //${tag}`,
    ],
  });
  const withMark = async (run: (mark: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'unit-run-'));
    try {
      await run(join(dir, 'runs'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('saves every unit as pending first, then settles it, and runs a lone unit serially', () =>
    withMark(async (mark) => {
      const unit = failingUnit(mark);
      const saved: number[][] = [];
      const results = await runUnits([unit], 4, (r) => saved.push(r.map((x) => x.exitCode)));
      expect(saved).toEqual([[PENDING], [1]]);
      expect(results.map((r) => r.exitCode)).toEqual([1]);
      expect(readFileSync(mark, 'utf8')).toBe('x');
      expect(failedUnits({ at: 'now', jobs: 4, results })).toEqual([unit]);
    }));

  it('reruns a failed unit serially after the parallel round', () =>
    withMark(async (mark) => {
      const units = [failingUnit(mark, 'a'), failingUnit(mark, 'b')];
      const saved: number[][] = [];
      await runUnits(units, 2, (r) => saved.push(r.map((x) => x.exitCode)));
      expect(readFileSync(mark, 'utf8')).toBe('xxxx');
      expect(saved[0]).toEqual([PENDING, PENDING]);
      expect(saved.at(-1)).toEqual([1, 1]);
    }));
});
