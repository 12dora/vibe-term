// `bun run test:e2e:changed [--base <ref>] [--list] [-- <playwright 参数>]`：
// 只跑受改动影响的 Playwright 用例，启动仍走 run-e2e.ts（端口 / tmux socket 处理保持一致）。
import { spawnSync } from 'node:child_process';
import { collectChangedFiles, parseBaseRef } from '../../../scripts/ci/unit-changed.ts';
import { ROOT, type Selection, selectSpecs, specPath } from './e2e-affected.ts';

type Options = { base?: string; list: boolean; passthrough: string[] };

export function parseArgs(argv: string[]): Options {
  const opts: Options = { list: false, passthrough: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--') {
      opts.passthrough = argv.slice(i + 1);
      break;
    }
    if (arg === '--list') opts.list = true;
    else if (arg === '--base') opts.base = parseBaseRef(argv[++i]);
    else if (arg.startsWith('--base=')) opts.base = parseBaseRef(arg.slice('--base='.length));
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

// mesh 用例自带 relay + 两个 node，须带 --project=mesh（run-e2e.ts 据此跳过 standalone 服务）。
export function groupByProject(selection: Selection): { project: string; specs: string[] }[] {
  const all = [...selection.keys()];
  const groups = [
    { project: 'chromium', specs: all.filter((s) => !s.startsWith('mesh-')) },
    { project: 'mesh', specs: all.filter((s) => s.startsWith('mesh-')) },
  ];
  return groups.filter((g) => g.specs.length > 0);
}

function formatSelection(selection: Selection): string {
  const lines: string[] = [];
  for (const { project, specs } of groupByProject(selection)) {
    lines.push(`[${project}] ${specs.length} 个用例`);
    for (const spec of specs) {
      const reasons = selection.get(spec) ?? [];
      const shown = reasons.slice(0, 2).join('；');
      const more = reasons.length > 2 ? `；…共 ${reasons.length} 项` : '';
      lines.push(`  ${spec}  <- ${shown}${more}`);
    }
  }
  return lines.join('\n');
}

function playwrightFilter(spec: string): string {
  return `${specPath(spec).replace(/\./g, '\\.')}$`;
}

function runGroup(project: string, specs: string[], passthrough: string[]): number {
  const args = ['run', 'scripts/run-e2e.ts', `--project=${project}`];
  args.push(...specs.map(playwrightFilter), ...passthrough);
  const result = spawnSync(process.execPath, args, {
    cwd: `${ROOT}/apps/fe`,
    stdio: 'inherit',
  });
  return result.status ?? 1;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const selection = selectSpecs(collectChangedFiles(opts.base));
  if (selection.size === 0) {
    console.log('无需运行 e2e：改动不影响任何用例');
    return;
  }
  console.log(formatSelection(selection));
  if (opts.list) return;
  const codes = groupByProject(selection).map(({ project, specs }) =>
    runGroup(project, specs, opts.passthrough)
  );
  process.exit(codes.find((code) => code !== 0) ?? 0);
}

if (import.meta.main) main();
