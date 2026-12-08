// 文件级反向导入图：改动文件 → 其（传递）导入者。覆盖全部 workspace 源码与测试。
// 边：
//   - 导入（相对、裸说明符经 resolveBare 解析）：补扩展名 / index，解析不到时按前缀匹配；经包名导入同时依赖该包 package.json；
//   - 按路径引用：精确文件或目录前缀（不补扩展名，目录不会塌缩成其 index.ts）；指向仓库根的不参与（运行器、dev 入口都会算仓库根）；
//     测试文件（*.test.ts）的改动只经导入与精确文件边传播，不经目录前缀（打包、扫描脚本都不读测试）；
//   - 测试文件按运行时位置读文件且路径不全是字面量（目录存进变量再拼等）：依赖本包全部非测试、非文档文件；
//   - scans：跨包扫描源码的测试显式声明所读目录，同样只看非测试、非文档文件。
import { posix } from 'node:path';
import { scanRefs } from './unit-imports';

// candidates：按优先级的候选路径（可省扩展名），取第一个落到已知文件的；manifest：经包名解析时该包的 package.json。
export type BareResolution = { candidates: string[]; manifest?: string };
export type ResolveBare = (importer: string, spec: string) => BareResolution | undefined;
// 受影响文件 → 让它受影响的、它所导入的文件；改动文件本身为 undefined。
export type Affected = Map<string, string | undefined>;

const SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];
const TEST_FILE = /\.test\.tsx?$/;
// 包级依赖与 scans 只关心代码与资源：文档改动不经此传播（精确路径引用仍可指向文档）。
const DOC_FILE = /\.md$/;

function resolveFile(base: string, known: ReadonlySet<string>): string | undefined {
  const stem = base.replace(/\.[mc]?jsx?$/, '');
  for (const candidate of [...SUFFIXES.map((s) => base + s), `${stem}.ts`, `${stem}.tsx`]) {
    if (known.has(candidate)) return candidate;
  }
  return undefined;
}

// scans：目录 → 依赖其下全部非测试、非文档文件的测试（SCAN_ROOTS 与动态路径读本包的测试）。
type Edges = {
  importers: Map<string, string[]>;
  prefixes: Map<string, string[]>;
  scans: Map<string, string[]>;
};

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function resolveSpec(
  file: string,
  spec: string,
  resolveBare: ResolveBare
): BareResolution | undefined {
  if (spec.startsWith('.')) return { candidates: [posix.join(posix.dirname(file), spec)] };
  return resolveBare(file, spec);
}

function addSpecEdges(
  edges: Edges,
  file: string,
  found: BareResolution,
  known: ReadonlySet<string>
) {
  if (found.manifest) push(edges.importers, found.manifest, file);
  const bases = found.candidates.map((c) => posix.normalize(c).replace(/\/$/, ''));
  const target = bases.map((base) => resolveFile(base, known)).find(Boolean);
  if (target) push(edges.importers, target, file);
  else for (const base of bases) push(edges.prefixes, base, file);
}

// scans：测试文件 → 它在运行时扫描的目录；packageOf：文件所属包目录（测试以动态路径读文件时依赖它）。
export type Scans = Readonly<Record<string, readonly string[]>>;
export type GraphOptions = {
  resolveBare?: ResolveBare;
  scans?: Scans;
  packageOf?: (file: string) => string | undefined;
};

function addPathEdge(edges: Edges, file: string, ref: string, known: ReadonlySet<string>): void {
  const path = posix.normalize(posix.join(posix.dirname(file), ref)).replace(/\/$/, '');
  if (path === '.' || path.startsWith('../')) return;
  push(known.has(path) ? edges.importers : edges.prefixes, path, file);
}

function addFileEdges(
  edges: Edges,
  file: string,
  content: string,
  ctx: { known: ReadonlySet<string>; options: GraphOptions }
): void {
  const refs = scanRefs(content, TEST_FILE.test(file));
  const resolveBare = ctx.options.resolveBare ?? (() => undefined);
  for (const spec of refs.imports) {
    const found = resolveSpec(file, spec, resolveBare);
    if (found) addSpecEdges(edges, file, found, ctx.known);
  }
  for (const ref of refs.paths) addPathEdge(edges, file, ref, ctx.known);
  const pkg = refs.dynamicPaths ? ctx.options.packageOf?.(file) : undefined;
  if (pkg) push(edges.scans, pkg, file);
}

function buildEdges(
  sources: ReadonlyMap<string, string>,
  known: ReadonlySet<string>,
  options: GraphOptions
): Edges {
  const edges: Edges = { importers: new Map(), prefixes: new Map(), scans: new Map() };
  for (const [test, dirs] of Object.entries(options.scans ?? {})) {
    for (const dir of dirs) push(edges.scans, dir, test);
  }
  for (const [file, content] of sources) addFileEdges(edges, file, content, { known, options });
  return edges;
}

function* dependentsOf(edges: Edges, file: string): Generator<string> {
  yield* edges.importers.get(file) ?? [];
  if (TEST_FILE.test(file)) return;
  const scanned = !DOC_FILE.test(file);
  for (let p = file; p; p = p.slice(0, Math.max(p.lastIndexOf('/'), 0))) {
    yield* edges.prefixes.get(p) ?? [];
    if (scanned) yield* edges.scans.get(p) ?? [];
  }
}

// 改动文件及其（传递）导入者。已删除的改动文件仍按路径参与解析。
export function affectedFiles(
  sources: ReadonlyMap<string, string>,
  changed: readonly string[],
  options: GraphOptions = {}
): Affected {
  const known = new Set([...sources.keys(), ...changed]);
  const edges = buildEdges(sources, known, options);
  const parent: Affected = new Map();
  const queue: string[] = [];
  for (const file of changed) {
    if (parent.has(file)) continue;
    parent.set(file, undefined);
    queue.push(file);
  }
  for (let i = 0; i < queue.length; i++) {
    for (const importer of dependentsOf(edges, queue[i])) {
      if (parent.has(importer)) continue;
      parent.set(importer, queue[i]);
      queue.push(importer);
    }
  }
  return parent;
}

// [改动文件, …, file]（最短导入链）。
export function chainOf(affected: Affected, file: string): string[] {
  const chain = [file];
  for (let cur = affected.get(file); cur !== undefined; cur = affected.get(cur)) chain.push(cur);
  return chain.reverse();
}
