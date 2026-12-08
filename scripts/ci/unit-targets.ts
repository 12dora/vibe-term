// 各 workspace 的单元测试目标（不含 apps/fe 的 Playwright e2e：其 `test` 脚本就是 e2e，单测用 `bun test src/`）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// split：并行模式下每个测试文件一个进程（大包的长尾）；retry：失败后逐文件隔离重跑（见 unit-run）。
export type TestTarget = { dir: string; args: string[]; retry?: boolean; split?: boolean };

export const ROOT = join(import.meta.dir, '..', '..');
export const GATEWAY = 'apps/gateway';

export const TARGETS: TestTarget[] = [
  { dir: 'packages/shared', args: ['test'] },
  { dir: 'packages/ws-client', args: ['test'] },
  { dir: 'packages/ghostty-terminal', args: ['test'] },
  { dir: 'packages/terminal-ui', args: ['test'] },
  { dir: 'packages/stores', args: ['test'] },
  { dir: 'packages/panels', args: ['test'] },
  { dir: 'packages/ui', args: ['test'] },
  { dir: 'packages/theme', args: ['test'] },
  { dir: 'packages/api-client', args: ['test'] },
  { dir: 'packages/notifications', args: ['test'] },
  { dir: 'packages/transfer', args: ['test'] },
  { dir: 'packages/cli', args: ['test'], split: true },
  { dir: 'packages/app', args: ['test', 'src'], split: true },
  { dir: 'apps/fe', args: ['test', 'src/'] },
  { dir: '.', args: ['test', 'scripts/complexity'] },
  { dir: '.', args: ['test', 'scripts/release'] },
  { dir: '.', args: ['test', 'scripts/ci'] },
];

// gateway 全量在一个进程里跑时，跨文件共享的 sqlite/端口/RTC 状态会互相打扰（closed database、
// DC 握手超时），本地实测 4 条 flake 隔离复跑全过。按 src 一级目录分进程跑，失败的目录单独重跑一次。
function hasTests(dir: string): boolean {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).some((f) =>
    /\.test\.tsx?$/.test(f)
  );
}

for (const entry of readdirSync(join(ROOT, GATEWAY, 'src'))) {
  const rel = join('src', entry);
  const isDir = statSync(join(ROOT, GATEWAY, rel)).isDirectory();
  if (isDir ? !hasTests(join(ROOT, GATEWAY, rel)) : !/\.test\.tsx?$/.test(entry)) continue;
  TARGETS.push({ dir: GATEWAY, args: ['test', rel], retry: true, split: true });
}

export function listTestFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.test\.tsx?$/.test(f) && !f.includes('node_modules'))
    .map((f) => f.replace(/\\/g, '/'));
}

// 目标覆盖的测试文件（相对 target.dir）。
export function testFilesOf(target: TestTarget): string[] {
  const [cmd, ...scopes] = target.args;
  if (cmd !== 'test') return [];
  const out: string[] = [];
  for (const scope of scopes.length > 0 ? scopes : ['.']) {
    const abs = join(ROOT, target.dir, scope);
    if (!existsSync(abs)) continue;
    if (statSync(abs).isDirectory()) {
      out.push(
        ...listTestFiles(abs).map((f) => (scope === '.' ? f : join(scope, f).replace(/\\/g, '/')))
      );
    } else if (/\.test\.tsx?$/.test(scope)) {
      out.push(scope.replace(/\\/g, '/'));
    }
  }
  return out;
}

// 仓库相对路径 → 覆盖它的测试目标。
export function testIndex(targets: readonly TestTarget[]): Map<string, TestTarget> {
  const out = new Map<string, TestTarget>();
  for (const target of targets) {
    for (const f of testFilesOf(target))
      out.set(target.dir === '.' ? f : `${target.dir}/${f}`, target);
  }
  return out;
}

function unitOf(target: TestTarget, files: readonly string[]): TestTarget {
  const unit: TestTarget = { dir: target.dir, args: ['test', ...files] };
  return target.retry ? { ...unit, retry: true } : unit;
}

const usesModuleMock = (target: TestTarget, file: string) =>
  readFileSync(join(ROOT, target.dir, file), 'utf8').includes('mock.module(');

// 选中的测试文件（相对 target.dir）→ 进程：并行且 split 时每文件一个；否则 mock.module 文件各自独立，其余合跑。
export function expandFiles(
  target: TestTarget,
  files: readonly string[],
  parallel: boolean
): TestTarget[] {
  if (parallel && target.split) return files.map((f) => unitOf(target, [f]));
  const isolated = files.filter((f) => usesModuleMock(target, f));
  const shared = files.filter((f) => !isolated.includes(f));
  return [
    ...(shared.length > 0 ? [unitOf(target, shared)] : []),
    ...isolated.map((f) => unitOf(target, [f])),
  ];
}

// bun 的 mock.module 是进程级且不可撤销：含它的测试文件必须各自独立进程跑，其余文件合跑一次。
export function expand(target: TestTarget): TestTarget[] {
  const [cmd, scope = ''] = target.args;
  if (cmd !== 'test') return [target];
  const base = join(ROOT, target.dir, scope);
  if (!existsSync(base) || !statSync(base).isDirectory()) return [target];
  const files = listTestFiles(base).map((f) => join(scope, f));
  if (!files.some((f) => usesModuleMock(target, f))) return [target];
  return expandFiles(target, files, false);
}

// 并行模式：split 目标（gateway 目录组、packages/app、packages/cli）拆成每文件一个进程，消掉长尾。
export function expandParallel(target: TestTarget): TestTarget[] {
  if (!target.split) return expand(target);
  const files = testFilesOf(target);
  return files.length > 0 ? expandFiles(target, files, true) : [target];
}
