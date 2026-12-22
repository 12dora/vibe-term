// 各 workspace 的单元测试入口（`bun run test:unit` / `test:changed` / `test:failed`）。
//   --changed  相对 HEAD 的改动（含未跟踪文件）→ 反向导入闭包内的单测文件
//   --base REF 另加 REF...HEAD 的已提交改动（隐含 --changed）
//   --failed   只重跑上次失败的目标（node_modules/.cache/vibeterm-unit/last.json）
//   --list     只打印选中的测试文件与原因链
//   --jobs N   并行度；缺省时若 PATH 上有 testq 则持有一个授权并以授权数并行，否则串行（CI）
import { spawnSync } from 'node:child_process';
import { collectChangedFiles, parseBaseRef } from './unit-changed';
import { type GraphOptions, affectedFiles } from './unit-graph';
import { loadSources } from './unit-imports';
import { SCAN_ROOTS, bareResolver, loadPackages, packageDirOf } from './unit-packages';
import {
  RECORD_REL,
  type RunRecord,
  type Save,
  failedUnits,
  mergeRecord,
  orderByDuration,
  readRecord,
  runUnits,
  writeRecord,
} from './unit-run';
import {
  FULL,
  type SelectContext,
  type Selected,
  formatSelection,
  isFullTrigger,
  selectTargets,
  targetLabel,
} from './unit-select';
import {
  ROOT,
  TARGETS,
  type TestTarget,
  expand,
  expandFiles,
  expandParallel,
  testFilesOf,
  testIndex,
} from './unit-targets';

export * from './unit-changed';
export * from './unit-graph';
export * from './unit-imports';
export * from './unit-packages';
export * from './unit-paths';
export * from './unit-run';
export * from './unit-select';
export * from './unit-targets';

export type Options = {
  changed: boolean;
  failed: boolean;
  list: boolean;
  jobs?: number;
  base?: string;
  units?: TestTarget[];
};

const TESTQ_MAX_WORKERS = 12;

const FLAGS: Record<string, (opts: Options) => void> = {
  '--changed': (opts) => {
    opts.changed = true;
  },
  '--failed': (opts) => {
    opts.failed = true;
  },
  '--list': (opts) => {
    opts.list = true;
  },
};

const VALUED: Record<string, (opts: Options, raw: string | undefined) => void> = {
  '--base': (opts, ref) => {
    opts.base = parseBaseRef(ref);
    opts.changed = true;
  },
  '--jobs': (opts, raw) => {
    const jobs = Number(raw);
    if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs 需要正整数，收到 ${raw}`);
    opts.jobs = jobs;
  },
  '--units': (opts, raw) => {
    if (!raw) throw new Error('--units 需要目标 JSON');
    opts.units = JSON.parse(raw) as TestTarget[];
  },
};

export function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { changed: false, failed: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i].split(/=(.*)/s, 2);
    const valued = VALUED[name];
    if (valued) valued(opts, inline ?? argv[++i]);
    else if (FLAGS[argv[i]]) FLAGS[argv[i]](opts);
    else throw new Error(`未知参数 ${argv[i]}`);
  }
  if (opts.changed && opts.failed) throw new Error('--changed/--base 与 --failed 不能同时使用');
  return opts;
}

export function resolveJobs(opts: Options, env: Record<string, string | undefined>): number {
  const granted = Number(env.TESTQ_WORKERS);
  if (opts.jobs !== undefined) return opts.jobs;
  return Number.isInteger(granted) && granted >= 1 ? granted : 1;
}

export function needsTestqGrant(
  opts: Options,
  env: Record<string, string | undefined>,
  hasTestq: boolean
): boolean {
  return opts.jobs === undefined && !env.TESTQ_WORKERS && hasTestq;
}

// 导入图覆盖全部 workspace 包与仓库根 scripts（运行器、preload、根测试目标）。
export function selectionContext(): SelectContext {
  const packages = loadPackages(ROOT);
  const sources = loadSources(ROOT, [...packages.map((p) => p.dir), 'scripts']);
  const options: GraphOptions = {
    resolveBare: bareResolver(packages),
    scans: SCAN_ROOTS,
    packageOf: packageDirOf(
      packages,
      TARGETS.filter((t) => t.dir === '.').map((t) => t.args[1])
    ),
  };
  return {
    packages,
    tests: testIndex(TARGETS),
    affected: (changed) => affectedFiles(sources, changed, options),
  };
}

// 选中项 → 进程。
export function unitsOf(item: Selected, parallel: boolean): TestTarget[] {
  if (item.files) return expandFiles(item.target, [...item.files.keys()], parallel);
  return parallel ? expandParallel(item.target) : expand(item.target);
}

function everything(reason: string): Selected[] {
  return TARGETS.map((target) => ({ target, reasons: [reason] }));
}

type Plan = { items: Selected[]; note?: string; units?: TestTarget[]; full?: boolean };

function plan(opts: Options): Plan {
  if (opts.units) {
    return {
      items: opts.units.map((target) => ({ target, reasons: ['指定目标'] })),
      units: opts.units,
    };
  }
  if (opts.failed) {
    const record = readRecord();
    if (!record) throw new Error('没有上次运行记录，先运行 bun run test:unit 或 test:changed');
    const units = failedUnits(record);
    return { items: units.map((target) => ({ target, reasons: ['上次运行失败'] })), units };
  }
  if (!opts.changed) return { items: everything('全量'), full: true };
  const files = collectChangedFiles(opts.base);
  const picked = selectTargets(TARGETS, files, selectionContext());
  if (picked !== FULL) return { items: picked };
  const triggers = files.filter(isFullTrigger).join('、');
  return { items: everything('全量'), note: `全局文件改动，全量运行：${triggers}`, full: true };
}

// 经 testq auto 调度到测试机或本机；命令以 bun 开头，远端缺 node_modules 时自动安装依赖。
function reexecUnderTestq(want: number, units?: TestTarget[]): number {
  const inner = ['bun', 'scripts/ci/unit-tests.ts'];
  if (units) inner.push('--units', JSON.stringify(units));
  const args = [
    'auto',
    '--want',
    String(want),
    '--mem-per',
    '600',
    '--label',
    'vibe-term unit',
    '--fetch',
    RECORD_REL,
    '--',
    ...inner,
  ];
  const result = spawnSync('testq', args, { cwd: ROOT, stdio: 'inherit' });
  return result.status ?? 1;
}

function report(results: RunRecord['results']): boolean {
  const failed = results.filter((r) => r.exitCode !== 0);
  const seconds = Math.round(results.reduce((sum, r) => sum + r.durationMs, 0) / 1000);
  console.log(`\n完成：${results.length} 个进程，失败 ${failed.length}（累计耗时 ${seconds}s）`);
  for (const r of failed) console.error(`!! ${targetLabel(r)}（exit ${r.exitCode}）`);
  if (failed.length > 0) console.error('只重跑失败项：bun run test:failed');
  return failed.length > 0;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { items, note, units, full } = plan(opts);
  if (items.length === 0) {
    console.log(opts.failed ? '上次运行没有失败目标' : '无需测试');
    return;
  }
  if (note) console.log(note);
  if (opts.list) {
    console.log(formatSelection(items, (t) => testFilesOf(t).length));
    return;
  }
  const parallelUnits = units ?? items.flatMap((i) => unitsOf(i, true));
  const useTestq = Boolean(Bun.which('testq'));
  if (needsTestqGrant(opts, process.env, useTestq)) {
    const prev = opts.failed ? readRecord() : undefined;
    const status = reexecUnderTestq(
      Math.min(TESTQ_MAX_WORKERS, parallelUnits.length),
      full ? undefined : parallelUnits
    );
    if (opts.failed && prev) {
      const fetched = readRecord();
      if (fetched) writeRecord(mergeRecord(prev, fetched));
    }
    process.exit(status);
  }
  const jobs = resolveJobs(opts, process.env);
  const all = units ?? (jobs > 1 ? parallelUnits : items.flatMap((i) => unitsOf(i, false)));
  const prev = readRecord();
  const startedAt = new Date().toISOString();
  const save: Save = (partial) => {
    const record: RunRecord = { at: startedAt, jobs, results: [...partial] };
    writeRecord(opts.failed ? mergeRecord(prev, record) : record);
  };
  const results = await runUnits(jobs > 1 ? orderByDuration(all, prev) : all, jobs, save);
  process.exit(report(results) ? 1 : 0);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`!! ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  });
}
