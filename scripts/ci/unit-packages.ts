// workspace 包信息：包名 → 源码入口（package.json exports / main）、tsconfig paths 别名，
// 以及「改动即该包测试全跑」的包级配置（package.json、bunfig.toml 及其 preload、tsconfig）。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { BareResolution } from './unit-graph';
import { isPathUnder } from './unit-paths';

type ExportValue = string | null | { [condition: string]: ExportValue } | ExportValue[];

export type PackageJson = {
  name?: string;
  main?: string;
  module?: string;
  exports?: ExportValue;
  workspaces?: string[];
};

export type PackageInfo = {
  dir: string;
  name?: string;
  // 子路径（'.'、'./x'、'./*'）→ 仓库相对路径（可含 *）
  exports: Record<string, string>;
  // tsconfig paths：别名（可含 *）→ 仓库相对路径（可含 *）
  aliases: Record<string, string>;
  // 仓库相对的文件或目录：其（或其导入链上的文件）改动 → 该包测试全跑
  config: string[];
};

// 不经导入、却影响整个包测试的外部输入（迁移目录、测试 env）。
const PACKAGE_EXTRAS: Record<string, string[]> = {
  'apps/gateway': ['apps/gateway/drizzle', 'apps/gateway/drizzle.config.ts', 'env/test.env'],
};

// 导入图看不到读取范围的测试 → 它读的目录或文件（仓库相对）：从仓库根扫描源码的，以及把目录存进变量后
// 越出本包读文件的。只有其中非测试、非文档文件的改动会选中它们；漏登记时 unit-graph.test.ts 的守卫失败。
export const SCAN_ROOTS: Record<string, string[]> = {
  'packages/app/src/runtime/boot-graph.test.ts': [
    'apps/gateway/src',
    'apps/gateway/package.json',
    'packages',
  ],
  'packages/app/src/tls/boot-lazy-imports.test.ts': [
    'apps/gateway/src',
    'packages/app/src',
    'packages/shared/src',
  ],
  'apps/fe/src/i18n/core-coverage.test.tsx': ['apps/fe/src', 'packages'],
  'packages/app/src/index.test.ts': ['apps/gateway/drizzle'],
  'packages/theme/src/presets.test.ts': ['packages/panels/src/code-viewer/hljs-terminal-theme.css'],
  'packages/theme/src/fonts/subset-faces.test.ts': ['apps/fe/src/index.css'],
  'packages/theme/src/exports-and-fonts.test.ts': ['apps/fe/public/fonts'],
  // 只含夹具字符串；真实仓库上的检查即守卫本身，由全量兜底。
  'scripts/ci/unit-graph.test.ts': [],
};

function firstString(value: ExportValue | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (!value) return undefined;
  for (const v of Array.isArray(value) ? value : Object.values(value)) {
    const found = firstString(v);
    if (found) return found;
  }
  return undefined;
}

function exportMap(dir: string, pkg: PackageJson): Record<string, string> {
  const raw = pkg.exports;
  const entries: Array<[string, ExportValue]> =
    typeof raw === 'object' && raw && !Array.isArray(raw) && Object.keys(raw)[0]?.startsWith('.')
      ? Object.entries(raw)
      : [['.', raw ?? pkg.module ?? pkg.main ?? null]];
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    const target = firstString(value);
    if (target) out[key] = posix.join(dir, target);
  }
  return out;
}

type TsConfig = { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function tsconfigAliases(root: string, dir: string): Record<string, string> {
  const options = readJson<TsConfig>(join(root, dir, 'tsconfig.json'))?.compilerOptions;
  const base = posix.join(dir, options?.baseUrl ?? '.');
  const out: Record<string, string> = {};
  for (const [alias, targets] of Object.entries(options?.paths ?? {})) {
    if (targets[0]) out[alias] = posix.join(base, targets[0]);
  }
  return out;
}

function preloads(root: string, dir: string): string[] {
  const path = join(root, dir, 'bunfig.toml');
  if (!existsSync(path)) return [];
  const line = readFileSync(path, 'utf8').match(/^\s*preload\s*=\s*(\[[^\]]*\]|"[^"]*")/m)?.[1];
  return [...(line ?? '').matchAll(/"([^"]+)"/g)].map((m) => posix.join(dir, m[1]));
}

function configFiles(root: string, dir: string): string[] {
  const tsconfigs = readdirSync(join(root, dir)).filter((f) => /^tsconfig.*\.json$/.test(f));
  return [
    ...['package.json', 'bunfig.toml', ...tsconfigs].map((f) => `${dir}/${f}`),
    ...preloads(root, dir),
    ...(PACKAGE_EXTRAS[dir] ?? []),
  ];
}

export function packageInfo(root: string, dir: string): PackageInfo {
  const pkg = readJson<PackageJson>(join(root, dir, 'package.json')) ?? {};
  return {
    dir,
    name: pkg.name,
    exports: exportMap(dir, pkg),
    aliases: tsconfigAliases(root, dir),
    config: configFiles(root, dir),
  };
}

export function workspaceDirs(root: string): string[] {
  const patterns = readJson<PackageJson>(join(root, 'package.json'))?.workspaces ?? [];
  const dirs: string[] = [];
  for (const pattern of patterns) {
    if (!pattern.endsWith('/*')) {
      dirs.push(pattern);
      continue;
    }
    const base = pattern.slice(0, -2);
    if (!existsSync(join(root, base))) continue;
    for (const entry of readdirSync(join(root, base)).sort()) dirs.push(`${base}/${entry}`);
  }
  return dirs.filter((dir) => existsSync(join(root, dir, 'package.json')));
}

export function loadPackages(root: string): PackageInfo[] {
  return workspaceDirs(root).map((dir) => packageInfo(root, dir));
}

// 文件所属的包（取最长目录前缀）。
export function ownerOf(packages: readonly PackageInfo[], file: string): PackageInfo | undefined {
  let best: PackageInfo | undefined;
  for (const pkg of packages) {
    if (isPathUnder(file, pkg.dir) && (!best || pkg.dir.length > best.dir.length)) best = pkg;
  }
  return best;
}

// 文件所属的包目录；不在包内时取 extraDirs（仓库根下的测试目录，如 scripts/ci）。
export function packageDirOf(packages: readonly PackageInfo[], extraDirs: readonly string[] = []) {
  return (file: string): string | undefined =>
    ownerOf(packages, file)?.dir ?? extraDirs.find((dir) => isPathUnder(file, dir));
}

// 精确键优先，其次最长前缀的 `*` 模式。
function matchPattern(map: Record<string, string>, key: string): string | undefined {
  if (map[key]) return map[key];
  let best: { prefix: string; value: string } | undefined;
  for (const [pattern, value] of Object.entries(map)) {
    const star = pattern.indexOf('*');
    if (star < 0) continue;
    const [prefix, suffix] = [pattern.slice(0, star), pattern.slice(star + 1)];
    if (!key.startsWith(prefix) || !key.endsWith(suffix) || key.length < pattern.length - 1) {
      continue;
    }
    if (best && best.prefix.length >= prefix.length) continue;
    const middle = key.slice(prefix.length, key.length - suffix.length);
    best = { prefix, value: value.replace('*', middle) };
  }
  return best?.value;
}

function packageEntry(pkg: PackageInfo): string | undefined {
  return pkg.exports['.'] ?? `${pkg.dir}/src/index`;
}

// 裸说明符 → 候选路径（可省扩展名）：导入方所在包的 tsconfig 别名在前（落不到文件时由调用方退到下一个），
// 再按 workspace 包名与 exports，子路径在 exports 里找不到时退到包入口。外部依赖返回 undefined。
export function bareResolver(packages: readonly PackageInfo[]) {
  const named = packages.filter((p) => p.name);
  return (importer: string, spec: string): BareResolution | undefined => {
    const own = ownerOf(packages, importer);
    const aliased = own && matchPattern(own.aliases, spec);
    const pkg = named.find((p) => spec === p.name || spec.startsWith(`${p.name}/`));
    const candidates = aliased ? [aliased] : [];
    if (!pkg?.name) return aliased ? { candidates } : undefined;
    const sub = spec === pkg.name ? '.' : `.${spec.slice(pkg.name.length)}`;
    candidates.push(matchPattern(pkg.exports, sub) ?? packageEntry(pkg));
    return { candidates, manifest: `${pkg.dir}/package.json` };
  };
}
