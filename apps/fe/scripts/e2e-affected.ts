// 改动文件 → 受影响的 Playwright 用例。映射表在 tests/e2e-affected.ts，这里只负责
// import 扫描（用例 → 其传递依赖的 helper / fixture / 外部源文件）与按表选择。
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  type AffectedEntry,
  ENTRIES,
  IGNORED,
  SHARED_RUNTIME,
  SMOKE_SPECS,
} from '../tests/e2e-affected.ts';

export const ROOT = resolve(import.meta.dir, '../../..');
export const TESTS_REL = 'apps/fe/tests';
// 写成相对本文件的目录引用：单测选择器据此把 tests/** 的改动连到守卫单测 src/e2e-affected.test.ts。
const TESTS_DIR = resolve(import.meta.dir, '../tests');

// 选中的用例 → 原因（去重、按出现顺序）
export type Selection = Map<string, string[]>;

const SPECIFIER = /(?:from\s*|import\s*\(?\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const SOURCE_EXT = /\.(?:tsx?|sh)$/;

const globs = new Map<string, Bun.Glob>();

export function globMatch(pattern: string, path: string): boolean {
  let glob = globs.get(pattern);
  if (!glob) {
    glob = new Bun.Glob(pattern);
    globs.set(pattern, glob);
  }
  return glob.match(path);
}

function anyMatch(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => globMatch(pattern, path));
}

export function listSpecs(): string[] {
  return readdirSync(TESTS_DIR)
    .filter((name) => name.endsWith('.spec.ts'))
    .sort();
}

const fileCache = new Map<string, boolean>();

function isFile(path: string): boolean {
  const cached = fileCache.get(path);
  if (cached !== undefined) return cached;
  let found = false;
  try {
    found = statSync(path).isFile();
  } catch {}
  fileCache.set(path, found);
  return found;
}

function candidatesOf(from: string, specifier: string): string[] {
  const base = resolve(dirname(from), specifier);
  return [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')];
}

const specifierCache = new Map<string, string[][]>();

// 磁盘上的文件优先；已删除（或改名前）的路径只要在改动集合里也算命中，仍导入它的用例照样被选中。
type OnDisk = (path: string) => boolean;
type Resolution = { onDisk: OnDisk; deleted: ReadonlySet<string> };

function importsOf(file: string, res: Resolution): string[] {
  let specs = specifierCache.get(file);
  if (!specs) {
    const text = readFileSync(file, 'utf8');
    specs = [...text.matchAll(SPECIFIER)].map((m) => candidatesOf(file, m[1] ?? ''));
    specifierCache.set(file, specs);
  }
  return specs
    .map((c) => c.find(res.onDisk) ?? c.find((p) => res.deleted.has(p)))
    .filter((p): p is string => p !== undefined);
}

function isFollowable(file: string, onDisk: OnDisk): boolean {
  return (
    file.startsWith(`${TESTS_DIR}/`) &&
    /\.tsx?$/.test(file) &&
    !file.endsWith('.spec.ts') &&
    onDisk(file)
  );
}

// 用例本身 + 经测试目录内 import 链可达的全部文件（含链上引用的 tests 外源文件与 fixture）。
function closureOf(spec: string, res: Resolution): Set<string> {
  const start = join(TESTS_DIR, spec);
  const seen = new Set<string>([start]);
  const queue = [start];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const dep of importsOf(file, res)) {
      if (seen.has(dep) || !SOURCE_EXT.test(dep)) continue;
      seen.add(dep);
      if (isFollowable(dep, res.onDisk)) queue.push(dep);
    }
  }
  return seen;
}

export function ownsFile(entry: AffectedEntry, file: string): boolean {
  const include = entry.owners.filter((o) => !o.startsWith('!'));
  const exclude = entry.owners.filter((o) => o.startsWith('!')).map((o) => o.slice(1));
  return anyMatch(include, file) && !anyMatch(exclude, file);
}

export function expandSpecs(patterns: readonly string[], specs: readonly string[]): string[] {
  return specs.filter((spec) => anyMatch(patterns, spec));
}

function addTo(selection: Selection, spec: string, reason: string): void {
  const reasons = selection.get(spec) ?? [];
  if (!reasons.includes(reason)) reasons.push(reason);
  selection.set(spec, reasons);
}

function isRuntimeSource(file: string): boolean {
  return /^(?:apps|packages)\//.test(file) && !file.startsWith(`${TESTS_REL}/`);
}

type Context = { specs: string[]; closures: Map<string, Set<string>>; selection: Selection };

function addImporters(ctx: Context, file: string): void {
  const abs = join(ROOT, file);
  for (const [spec, closure] of ctx.closures) {
    if (!closure.has(abs)) continue;
    addTo(
      ctx.selection,
      spec,
      abs === join(TESTS_DIR, spec) ? `${file} [用例改动]` : `${file} [导入链]`
    );
  }
}

function addMapped(ctx: Context, file: string): boolean {
  let mapped = false;
  for (const entry of ENTRIES) {
    if (!ownsFile(entry, file)) continue;
    mapped = true;
    for (const spec of expandSpecs(entry.specs, ctx.specs)) {
      addTo(ctx.selection, spec, `${file} [${entry.name}]`);
    }
  }
  if (anyMatch(SHARED_RUNTIME, file)) {
    mapped = true;
    for (const spec of expandSpecs(SMOKE_SPECS, ctx.specs)) {
      addTo(ctx.selection, spec, `${file} [冒烟：运行时共用]`);
    }
  }
  return mapped;
}

function addUnmapped(ctx: Context, file: string): void {
  for (const spec of expandSpecs(SMOKE_SPECS, ctx.specs)) {
    addTo(ctx.selection, spec, `${file} [冒烟：未映射的运行时源码]`);
  }
}

// onDisk 仅供测试模拟已删除的文件。
export function selectSpecs(changed: readonly string[], onDisk: OnDisk = isFile): Selection {
  const specs = listSpecs();
  const deleted = new Set(changed.map((f) => join(ROOT, f)).filter((abs) => !onDisk(abs)));
  const res: Resolution = { onDisk, deleted };
  const closures = new Map(specs.map((spec) => [spec, closureOf(spec, res)] as const));
  const ctx: Context = { specs, closures, selection: new Map() };
  for (const file of changed) {
    addImporters(ctx, file);
    if (anyMatch(IGNORED, file)) continue;
    if (!addMapped(ctx, file) && isRuntimeSource(file)) addUnmapped(ctx, file);
  }
  const ordered = [...ctx.selection].sort(([a], [b]) => a.localeCompare(b));
  return new Map(ordered);
}

export function specPath(spec: string): string {
  return relative(join(ROOT, 'apps/fe'), join(TESTS_DIR, spec));
}
