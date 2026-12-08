// 廉价的导入扫描（正则，不解析 AST），供文件级导入图使用。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const IMPORT_RE = /(?:\bfrom|\bimport|\brequire|\bmock\.module)\s*\(?\s*['"]([^'"\s]+)['"]/g;
// 按路径引用（拉起被测入口的子进程、读源码文本或资源目录），没有静态导入：
// `resolve/join(<本文件目录>, 'a', 'b')`（import.meta.dir / dirname / dirname(fileURLToPath(import.meta.url))，
// 全部字面量参数依次拼接）、`new URL('./x', import.meta.url)`、`${import.meta.dir}/x`。
const HERE = String.raw`(?:import\.meta\.dir(?:name)?|(?:path\.)?dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\))`;
const LITERAL = String.raw`['"][^'"]+['"]`;
const JOIN_RE = new RegExp(
  String.raw`\b(?:resolve|join)\(\s*${HERE}((?:\s*,\s*${LITERAL})+)\s*[,)]`,
  'g'
);
const URL_RE = /\bnew URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
const TEMPLATE_RE = /`\$\{import\.meta\.dir\}\/([^`$]+)`/g;
// 测试常把本文件目录存进变量再拼路径：测试文件里 './'、'../' 开头且带具体路径段的字面量都按路径引用算
// （宁多勿漏）；只有点段的 '../..' 多是数据（非法路径用例）。
const TEST_LITERAL_RE = /['"`](\.{1,2}\/(?:\.\.\/)*[^'"`$\s./][^'"`$\s]*)['"`]/g;
// 运行时按本文件位置定位路径的迹象。
const RUNTIME_PATH_RE = /\bimport\.meta\.(?:dir|dirname|url)\b|\bprocess\.cwd\(\)/;
// 能完整读出目标的写法（全字面量参数，已由 paths 精确表达），去掉后仍有运行时定位即为「动态」：
// 目录存进变量再拼、参数非字面量等，这类测试可能读本包任意文件。
const CAPTURED_RES = [
  new RegExp(String.raw`\b(?:resolve|join)\(\s*${HERE}(?:\s*,\s*${LITERAL})+\s*\)`, 'g'),
  URL_RE,
  TEMPLATE_RE,
];

const relative = (ref: string) => (ref.startsWith('.') ? ref : `./${ref}`);

function joinedLiterals(args: string): string {
  return [...args.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]).join('/');
}

// imports：导入说明符（相对路径或裸说明符，按模块解析）；paths：按路径引用（相对本文件，精确文件或目录前缀）；
// dynamicPaths：测试文件按运行时位置读文件且路径不全是字面量（依赖本包全部文件）。
export type FileRefs = { imports: string[]; paths: string[]; dynamicPaths: boolean };

function hasDynamicPaths(content: string): boolean {
  const rest = CAPTURED_RES.reduce((text, re) => text.replace(re, ''), content);
  return RUNTIME_PATH_RE.test(rest);
}

export function scanRefs(content: string, isTest = false): FileRefs {
  const imports = [...content.matchAll(IMPORT_RE)].map((m) => m[1].replace(/\?.*$/, ''));
  const paths = [
    ...[...content.matchAll(JOIN_RE)].map((m) => joinedLiterals(m[1])),
    ...[...content.matchAll(URL_RE)].map((m) => m[1]),
    ...[...content.matchAll(TEMPLATE_RE)].map((m) => m[1]),
    ...(isTest ? [...content.matchAll(TEST_LITERAL_RE)].map((m) => m[1]) : []),
  ].map(relative);
  const importSet = new Set(imports);
  return {
    imports: [...importSet],
    paths: [...new Set(paths)].filter((path) => !importSet.has(path)),
    dynamicPaths: isTest && hasDynamicPaths(content),
  };
}

function walk(root: string, rel: string, out: string[]): void {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) walk(root, path, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(path);
  }
}

// dirs（相对 root）下全部 ts/tsx 源码：路径（相对 root）→ 内容。
export function loadSources(root: string, dirs: readonly string[]): Map<string, string> {
  const files: string[] = [];
  for (const dir of dirs) walk(root, dir, files);
  return new Map(files.map((file) => [file, readFileSync(join(root, file), 'utf8')]));
}
