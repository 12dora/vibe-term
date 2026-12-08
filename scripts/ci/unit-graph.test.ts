import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import {
  ROOT,
  SCAN_ROOTS,
  type Selected,
  TARGETS,
  affectedFiles,
  bareResolver,
  chainOf,
  collectChangedFiles,
  loadPackages,
  packageDirOf,
  parseBaseRef,
  scanRefs,
  selectTargets,
  selectionContext,
  testIndex,
} from './unit-tests';

describe('import scan', () => {
  it('separates imports from path references', () => {
    const src = [
      "import a from './a';",
      'import type { B } from "../b";',
      "export * from './c';",
      "import './side';",
      "const d = await import('./d');",
      "const e = require('./e');",
      "mock.module('../f', () => ({}));",
      "import s from '@vibeterm/shared/auth';",
      "import raw from './g.svg?raw';",
      'import {\n  h,\n} from\n  "./h";',
      "spawn([process.execPath, resolve(import.meta.dir, 'entry.ts')]);",
      "const dir = join(import.meta.dir, '../../drizzle');",
      "new URL('./worker.ts', import.meta.url);",
      'Bun.file(`${import.meta.dir}/main.tsx`);',
    ].join('\n');
    expect(scanRefs(src)).toEqual({
      imports: [
        './a',
        '../b',
        './c',
        './side',
        './d',
        './e',
        '../f',
        '@vibeterm/shared/auth',
        './g.svg',
        './h',
      ],
      paths: ['./entry.ts', '../../drizzle', './worker.ts', './main.tsx'],
      dynamicPaths: false,
    });
  });

  it('joins every literal argument and anchors on fileURLToPath and import.meta.dirname', () => {
    const src = [
      'const a = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../locales");',
      "const b = join(dirname(fileURLToPath(import.meta.url)), '..');",
      "const c = resolve(import.meta.dirname, 'fixtures');",
      "const d = join(\n  import.meta.dir,\n  '..',\n  'docs',\n  'spec.md'\n);",
      "const e = join(import.meta.dir, 'tmp', name);",
    ].join('\n');
    expect(scanRefs(src).paths).toEqual([
      '../locales',
      '..',
      './fixtures',
      '../docs/spec.md',
      './tmp',
    ]);
  });

  it('counts relative literals and dynamic runtime path use in test files only', () => {
    const src = [
      'const fontsDir = path.dirname(fileURLToPath(import.meta.url));',
      "const fonts = path.resolve(fontsDir, '../../resources/fonts');",
      "const css = join(dir, './tokens.css');",
      "expect(() => assertNodeId('../..')).toThrow();",
    ].join('\n');
    expect(scanRefs(src)).toEqual({
      imports: [],
      paths: [],
      dynamicPaths: false,
    });
    expect(scanRefs(src, true)).toEqual({
      imports: [],
      paths: ['../../resources/fonts', './tokens.css'],
      dynamicPaths: true,
    });
    expect(scanRefs('const root = process.cwd();', true).dynamicPaths).toBe(true);
    const literal = scanRefs("spawn(resolve(import.meta.dir, 'entry.ts'));", true);
    expect(literal.dynamicPaths).toBe(false);
  });

  const files = (entries: Record<string, string>) => new Map(Object.entries(entries));

  it('returns importers transitively with the shortest chain', () => {
    const got = affectedFiles(
      files({
        'a/core.ts': '',
        'b/read.ts': "import { x } from '../a/core';",
        'c/handler.ts': "import { r } from '../b/read.js';",
        'd/other.ts': "import { y } from './local';",
        'd/local.ts': '',
      }),
      ['a/core.ts']
    );
    expect([...got.keys()].sort()).toEqual(['a/core.ts', 'b/read.ts', 'c/handler.ts']);
    expect(chainOf(got, 'c/handler.ts')).toEqual(['a/core.ts', 'b/read.ts', 'c/handler.ts']);
  });

  it('resolves directory index imports, trailing slashes and import cycles', () => {
    const got = affectedFiles(
      files({
        'lib/index.ts': "export * from './util';",
        'lib/util.ts': "import './index';",
        'api/route.test.ts': "import { u } from '../lib';",
        'api/other.ts': "import { u } from '../lib/';",
      }),
      ['lib/util.ts']
    );
    expect([...got.keys()].sort()).toEqual([
      'api/other.ts',
      'api/route.test.ts',
      'lib/index.ts',
      'lib/util.ts',
    ]);
  });

  it('treats a directory path reference as a prefix and a file path reference as exact', () => {
    const sources = files({
      'gw/src/db.test.ts': "const d = join(import.meta.dir, '../drizzle');",
      'gw/src/walk.ts': "const src = join(import.meta.dir, '../src');",
      'gw/src/index.ts': '',
      'gw/src/spawn.ts': "spawn(resolve(import.meta.dir, 'entry.ts'));",
      'gw/src/entry.ts': '',
      'gw/src/entry.test.ts': '',
    });
    const hit = (changed: string, file: string) => affectedFiles(sources, [changed]).has(file);
    expect(hit('gw/drizzle/0001.sql', 'gw/src/db.test.ts')).toBe(true);
    expect(hit('gw/drizzle.config.ts', 'gw/src/db.test.ts')).toBe(false);
    expect(hit('gw/src/deep/x.ts', 'gw/src/walk.ts')).toBe(true);
    expect(hit('gw/src/entry.ts', 'gw/src/spawn.ts')).toBe(true);
    expect(hit('gw/src/entry.tsx', 'gw/src/spawn.ts')).toBe(false);
  });

  it('never propagates a test file change through directory or package-wide edges', () => {
    const sources = files({
      'gw/src/walk.ts': "const src = join(import.meta.dir, '../src');",
      'gw/src/a.test.ts': '',
      'gw/src/reader.test.ts': 'const x = readFileSync(join(import.meta.dir, name));',
    });
    const got = affectedFiles(sources, ['gw/src/a.test.ts'], { packageOf: () => 'gw' });
    expect([...got.keys()]).toEqual(['gw/src/a.test.ts']);
  });

  it('makes a test with dynamic runtime paths depend on its whole package, not a literal one', () => {
    const sources = files({
      'gw/src/reader.test.ts': 'const x = readFileSync(join(import.meta.dir, name));',
      'gw/src/plain.test.ts': "import { y } from './y';",
      'gw/src/literal.test.ts': "spawn(resolve(import.meta.dir, 'entry.ts'));",
      'gw/src/y.ts': '',
    });
    const options = { packageOf: (f: string) => (f.startsWith('gw/') ? 'gw' : undefined) };
    const keys = (changed: string) => [...affectedFiles(sources, [changed], options).keys()];
    expect(keys('gw/assets/logo.svg')).toEqual(['gw/assets/logo.svg', 'gw/src/reader.test.ts']);
    expect(keys('gw/README.md')).toEqual(['gw/README.md']);
    expect(keys('other/x.ts')).toEqual(['other/x.ts']);
    expect(keys('gw/src/entry.ts')).toEqual([
      'gw/src/entry.ts',
      'gw/src/literal.test.ts',
      'gw/src/reader.test.ts',
    ]);
  });

  it('ignores path references that resolve to the repo root or above', () => {
    const sources = files({ 'a/b/root.test.ts': "const r = join(import.meta.dir, '../..');" });
    expect(affectedFiles(sources, ['c/x.ts']).has('a/b/root.test.ts')).toBe(false);
  });
});

describe('workspace packages', () => {
  const write = (root: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  };

  it('reads names, exports, tsconfig paths and package config from disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'unit-packages-'));
    try {
      write(root, {
        'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/web'] }),
        'packages/a/package.json': JSON.stringify({
          name: '@x/a',
          exports: { '.': { bun: './src/index.ts' }, './*': './src/*.ts' },
        }),
        'packages/a/bunfig.toml': '[test]\npreload = ["./setup.ts", "../../scripts/p.ts"]\n',
        'packages/b/package.json': JSON.stringify({ name: 'b', main: 'lib/main.ts' }),
        'packages/b/tsconfig.build.json': '{}',
        'packages/notes/README.md': '',
        'apps/web/package.json': JSON.stringify({ name: 'web' }),
        'apps/web/tsconfig.json': JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@/*': ['src/*'], '@x/a': ['../../packages/a/src'] },
          },
        }),
      });
      const got = loadPackages(root);
      expect(got.map((p) => p.dir)).toEqual(['packages/a', 'packages/b', 'apps/web']);
      expect(got[0].exports).toEqual({
        '.': 'packages/a/src/index.ts',
        './*': 'packages/a/src/*.ts',
      });
      expect(got[0].config).toEqual([
        'packages/a/package.json',
        'packages/a/bunfig.toml',
        'packages/a/setup.ts',
        'scripts/p.ts',
      ]);
      expect(got[1].exports).toEqual({ '.': 'packages/b/lib/main.ts' });
      expect(got[1].config).toContain('packages/b/tsconfig.build.json');
      expect(got[2].aliases).toEqual({ '@/*': 'apps/web/src/*', '@x/a': 'packages/a/src' });
      const resolve = bareResolver(got);
      const manifest = (dir: string) => ({ manifest: `${dir}/package.json` });
      expect(resolve('apps/web/src/x.ts', '@/pages/home')).toEqual({
        candidates: ['apps/web/src/pages/home'],
      });
      expect(resolve('apps/web/src/x.ts', '@x/a')).toEqual({
        candidates: ['packages/a/src', 'packages/a/src/index.ts'],
        ...manifest('packages/a'),
      });
      expect(resolve('packages/b/x.ts', '@x/a/util')).toEqual({
        candidates: ['packages/a/src/util.ts'],
        ...manifest('packages/a'),
      });
      expect(resolve('packages/a/x.ts', 'b/deep/thing')).toEqual({
        candidates: ['packages/b/lib/main.ts'],
        ...manifest('packages/b'),
      });
      expect(resolve('packages/a/x.ts', 'react')).toBeUndefined();
      expect(resolve('packages/a/x.ts', 'bee')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 读全仓源码：空闲时约 1 s，宿主满载时 IO 可到一分钟以上。
  it('selects a single file for a leaf test in the real workspace', () => {
    const file = 'apps/gateway/src/mesh/peer-manager.test.ts';
    const got = selectTargets(TARGETS, [file], selectionContext()) as Selected[];
    expect(got.map((s) => [s.target.args[1], [...(s.files?.keys() ?? [])]])).toEqual([
      ['src/mesh', ['src/mesh/peer-manager.test.ts']],
    ]);
  }, 180_000);
});

describe('cross-package scans', () => {
  // 导入图看得见全字面量的路径引用；看不见的是指向仓库根的引用，以及目录存进变量后再拼路径的测试
  // 越出本包读文件：这两类必须在 SCAN_ROOTS 登记所读目录。
  it('declares the scanned directories of tests whose reads outside their package are invisible', () => {
    const owner = packageDirOf(loadPackages(ROOT), [
      'scripts/ci',
      'scripts/complexity',
      'scripts/release',
    ]);
    const target = (file: string, ref: string) =>
      posix.normalize(posix.join(posix.dirname(file), ref)).replace(/\/$/, '');
    const outside = (file: string, path: string) => {
      const own = owner(file);
      return !path.startsWith('../') && !(own && (path === own || path.startsWith(`${own}/`)));
    };
    const undeclared = [...testIndex(TARGETS).keys()].filter((file) => {
      if (SCAN_ROOTS[file]) return false;
      const refs = scanRefs(readFileSync(join(ROOT, file), 'utf8'), true);
      const paths = refs.paths.map((ref) => target(file, ref));
      return paths.includes('.') || (refs.dynamicPaths && paths.some((p) => outside(file, p)));
    });
    expect(undeclared).toEqual([]);
  });
});

describe('changed files', () => {
  const git = (cwd: string, ...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=alice', '-c', 'user.email=alice@example.com', ...args], {
      cwd,
    });

  it('lists both paths of a rename, committed or not, plus untracked files', () => {
    const repo = mkdtempSync(join(tmpdir(), 'unit-changed-'));
    try {
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n'.repeat(20));
      writeFileSync(join(repo, 'c.ts'), 'export const c = 1;\n'.repeat(20));
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'base');
      git(repo, 'mv', 'a.ts', 'b.ts');
      git(repo, 'commit', '-qm', 'rename');
      git(repo, 'mv', 'c.ts', 'd.ts');
      writeFileSync(join(repo, 'new.ts'), '');
      expect(collectChangedFiles(undefined, repo).sort()).toEqual(['c.ts', 'd.ts', 'new.ts']);
      expect(collectChangedFiles('HEAD~1', repo).sort()).toEqual([
        'a.ts',
        'b.ts',
        'c.ts',
        'd.ts',
        'new.ts',
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects a missing --base value or one that looks like a flag', () => {
    expect(parseBaseRef('origin/main')).toBe('origin/main');
    expect(() => parseBaseRef(undefined)).toThrow();
    expect(() => parseBaseRef('')).toThrow();
    expect(() => parseBaseRef('--list')).toThrow();
    expect(() => parseBaseRef('-x')).toThrow();
  });
});
