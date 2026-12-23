// --changed 选择（文件级）：改动文件 → 反向导入闭包 → 闭包内的单测文件（含改动的测试文件本身）。
// 包级配置（package.json、bunfig.toml 及其 preload、tsconfig、迁移等）落在闭包内时该包测试全跑。
import { type Affected, chainOf } from './unit-graph';
import type { PackageInfo } from './unit-packages';
import { isPathUnder, posix } from './unit-paths';
import type { TestTarget } from './unit-targets';

export const FULL = 'FULL' as const;

// files 缺省表示整个目标；否则只跑这些测试文件（相对 target.dir）→ 选中原因。
export type Selected = { target: TestTarget; reasons: string[]; files?: Map<string, string> };

export type SelectContext = {
  packages: readonly PackageInfo[];
  // 仓库相对的测试文件 → 覆盖它的目标
  tests: ReadonlyMap<string, TestTarget>;
  affected: (changed: readonly string[]) => Affected;
};

const FULL_FILES = new Set([
  'bun.lock',
  'package.json',
  'biome.json',
  'tsconfig.json',
  'bunfig.toml',
  'scripts/test/preload.ts',
  'scripts/test/kdf-preload.ts',
  'scripts/test/memory-db-preload.ts',
]);
// 运行器自身（unit-*.ts，不含测试文件）：改动后无法信任增量选择。
const RUNNER_FILE = /^scripts\/ci\/unit-[^/]+(?<!\.test)\.ts$/;
const MAX_REASONS = 3;
const MAX_FILES = 20;

export function isFullTrigger(file: string): boolean {
  return FULL_FILES.has(file) || RUNNER_FILE.test(file);
}

// 导入链 → 原因：中间层多时只留首尾。
function compactChain(chain: readonly string[]): string {
  if (chain.length <= 3) return chain.join(' → ');
  return `${chain[0]} → …${chain.length - 2} 层… → ${chain[chain.length - 1]}`;
}

// 测试文件的导入链（末尾是它自己）→ 原因。
export function formatChain(chain: readonly string[]): string {
  return chain.length > 1 ? compactChain(chain.slice(0, -1)) : '改动';
}

function packageWide(packages: readonly PackageInfo[], affected: Affected): Map<string, string> {
  const wide = new Map<string, string>();
  for (const file of affected.keys()) {
    for (const pkg of packages) {
      if (wide.has(pkg.dir) || !pkg.config.some((c) => isPathUnder(file, c))) continue;
      wide.set(pkg.dir, `${compactChain(chainOf(affected, file))}（包级配置）`);
    }
  }
  return wide;
}

function pickFiles(ctx: SelectContext, affected: Affected, wide: ReadonlyMap<string, string>) {
  const picked = new Map<TestTarget, Map<string, string>>();
  for (const file of affected.keys()) {
    const target = ctx.tests.get(file);
    if (!target || wide.has(target.dir)) continue;
    const rel = target.dir === '.' ? file : file.slice(target.dir.length + 1);
    const files = picked.get(target) ?? new Map<string, string>();
    files.set(rel, formatChain(chainOf(affected, file)));
    picked.set(target, files);
  }
  return picked;
}

export function selectTargets(
  targets: readonly TestTarget[],
  changedFiles: readonly string[],
  ctx: SelectContext
): typeof FULL | Selected[] {
  const files = changedFiles.map(posix).filter(Boolean);
  if (files.length === 0) return [];
  if (files.some(isFullTrigger)) return FULL;
  const affected = ctx.affected(files);
  const wide = packageWide(ctx.packages, affected);
  const picked = pickFiles(ctx, affected, wide);
  const out: Selected[] = [];
  for (const target of targets) {
    const reason = wide.get(target.dir);
    const files = picked.get(target);
    if (reason) out.push({ target, reasons: [reason] });
    else if (files) out.push({ target, reasons: [], files });
  }
  return out;
}

export function targetLabel(target: TestTarget): string {
  const [head, ...rest] = target.args;
  const shown = rest.slice(0, 2).join(' ');
  const more = rest.length > 2 ? ` (+${rest.length - 2})` : '';
  return `${target.dir}: bun ${[head, shown].filter(Boolean).join(' ')}${more}`;
}

function formatItem(item: Selected, count: number): string[] {
  const { target, reasons, files } = item;
  if (!files) {
    const lines = [`  ${targetLabel(target)}（全部 ${count} 个文件）`];
    for (const reason of reasons.slice(0, MAX_REASONS)) lines.push(`    原因：${reason}`);
    if (reasons.length > MAX_REASONS) lines.push(`    … 另有 ${reasons.length - MAX_REASONS} 条`);
    return lines;
  }
  const lines = [`  ${targetLabel(target)}（${files.size} 个文件）`];
  for (const [file, reason] of [...files].slice(0, MAX_FILES)) {
    lines.push(`    ${file} ← ${reason}`);
  }
  if (files.size > MAX_FILES) lines.push(`    … 另有 ${files.size - MAX_FILES} 个文件`);
  return lines;
}

// countOf：整个目标的测试文件数。
export function formatSelection(
  items: readonly Selected[],
  countOf: (target: TestTarget) => number
): string {
  const counts = items.map((item) => item.files?.size ?? countOf(item.target));
  const total = counts.reduce((a, b) => a + b, 0);
  const lines = [`共 ${items.length} 个目标，${total} 个测试文件：`];
  for (const [i, item] of items.entries()) lines.push(...formatItem(item, counts[i]));
  return lines.join('\n');
}
