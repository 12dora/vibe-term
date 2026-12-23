import { describe, expect, it } from 'bun:test';
import {
  FULL,
  type PackageInfo,
  type SelectContext,
  type Selected,
  type TestTarget,
  affectedFiles,
  bareResolver,
  formatSelection,
  selectTargets,
} from './unit-tests';

const shared: TestTarget = { dir: 'packages/shared', args: ['test'] };
const wsClient: TestTarget = { dir: 'packages/ws-client', args: ['test'] };
const app: TestTarget = { dir: 'packages/app', args: ['test', 'src'], split: true };
const fe: TestTarget = { dir: 'apps/fe', args: ['test', 'src/'] };
const ciScripts: TestTarget = { dir: '.', args: ['test', 'scripts/ci'] };
const mesh: TestTarget = {
  dir: 'apps/gateway',
  args: ['test', 'src/mesh'],
  retry: true,
  split: true,
};
const ws: TestTarget = { dir: 'apps/gateway', args: ['test', 'src/ws'], retry: true, split: true };
const targets = [shared, wsClient, app, fe, ciScripts, mesh, ws];

const pkg = (dir: string, extra: Partial<PackageInfo> = {}): PackageInfo => ({
  dir,
  exports: {},
  aliases: {},
  config: [`${dir}/package.json`, `${dir}/bunfig.toml`],
  ...extra,
});
const packages: PackageInfo[] = [
  pkg('apps/fe', {
    name: '@vibeterm/fe',
    aliases: { '@/*': 'apps/fe/src/*', '@vibeterm/ui/*': 'packages/ui/src/components/*' },
  }),
  pkg('apps/gateway', {
    name: '@vibeterm/gateway',
    aliases: { '@vibeterm/shared': 'packages/shared/src' },
    config: [
      'apps/gateway/package.json',
      'apps/gateway/test-preload.ts',
      'apps/gateway/drizzle',
      'env/test.env',
    ],
  }),
  pkg('packages/app', { name: 'vibeterm-cli' }),
  pkg('packages/shared', {
    name: '@vibeterm/shared',
    exports: {
      '.': 'packages/shared/src/index.ts',
      './auth': 'packages/shared/src/auth/index.ts',
    },
  }),
  pkg('packages/ui', {
    name: '@vibeterm/ui',
    exports: {
      '.': 'packages/ui/src/index.ts',
      './sw-activation': 'packages/ui/src/sw-activation.ts',
      './*': 'packages/ui/src/components/*.tsx',
    },
  }),
  pkg('packages/ws-client', {
    name: '@vibeterm/ws-client',
    exports: { '.': 'packages/ws-client/src/index.ts', './*': 'packages/ws-client/src/*.ts' },
  }),
];

const sources = new Map(
  Object.entries({
    'packages/shared/src/index.ts': "export * from './roles';",
    'packages/shared/src/roles.ts': '',
    'packages/shared/src/roles.test.ts': "import { r } from './roles';",
    'packages/shared/src/auth/index.ts': "export * from './key';",
    'packages/shared/src/auth/key.ts': '',
    'packages/shared/src/env.ts': '',
    'packages/ws-client/src/codec.ts': "import { r } from '@vibeterm/shared';",
    'packages/ws-client/src/codec.test.ts': "import { c } from './codec';",
    'packages/ws-client/src/canonical.test.ts':
      "import { t } from '../../../apps/gateway/src/ws/tree';",
    'apps/gateway/test-preload.ts': "import '../../packages/shared/src/env';",
    'apps/gateway/src/ws/tree.ts': "import { k } from '@vibeterm/shared/auth';",
    'apps/gateway/src/ws/tree.test.ts': "import { t } from './tree';",
    'apps/gateway/src/mesh/peer.ts': "import { gone } from './gone';",
    'apps/gateway/src/mesh/peer.test.ts': "import { p } from './peer';",
    'packages/app/src/version.test.ts': "import pkg from '../package.json';",
    'apps/fe/src/page.tsx': "import { c } from '@vibeterm/ws-client/codec';",
    'apps/fe/src/page.test.tsx': "import { Page } from '@/page';",
    'apps/fe/src/style.test.ts': "import './style.css?inline';",
    'apps/fe/tests/page.spec.ts': "import '../src/page';",
    'apps/fe/scripts/e2e-affected.ts': "const dir = resolve(import.meta.dir, '../tests');",
    'apps/fe/src/e2e-affected.test.ts': "import { selectSpecs } from '../scripts/e2e-affected';",
    'packages/ui/src/sw-activation.ts': '',
    'packages/ui/src/components/button.tsx': '',
    'apps/fe/src/sw/register.ts': "import { a } from '@vibeterm/ui/sw-activation';",
    'apps/fe/src/sw/register.test.ts': "import { r } from './register';",
    'apps/fe/src/button.test.tsx': "import { Button } from '@vibeterm/ui/button';",
    'packages/app/src/boot.test.ts': "const ROOT = join(import.meta.dir, '../../..');",
    'scripts/ci/sensitive-content.ts': '',
    'scripts/ci/sensitive-content.test.ts': "import { scan } from './sensitive-content';",
  })
);

const tests = new Map<string, TestTarget>([
  ['packages/shared/src/roles.test.ts', shared],
  ['packages/ws-client/src/codec.test.ts', wsClient],
  ['packages/ws-client/src/canonical.test.ts', wsClient],
  ['apps/gateway/src/ws/tree.test.ts', ws],
  ['apps/gateway/src/mesh/peer.test.ts', mesh],
  ['packages/app/src/version.test.ts', app],
  ['apps/fe/src/page.test.tsx', fe],
  ['apps/fe/src/style.test.ts', fe],
  ['apps/fe/src/e2e-affected.test.ts', fe],
  ['apps/fe/src/sw/register.test.ts', fe],
  ['apps/fe/src/button.test.tsx', fe],
  ['packages/app/src/boot.test.ts', app],
  ['scripts/ci/sensitive-content.test.ts', ciScripts],
]);

const ctx: SelectContext = {
  packages,
  tests,
  affected: (changed) =>
    affectedFiles(sources, changed, {
      resolveBare: bareResolver(packages),
      scans: { 'packages/app/src/boot.test.ts': ['apps/gateway/src/mesh'] },
    }),
};

function pick(files: string[]): typeof FULL | Array<[TestTarget, string[] | 'all']> {
  const got = selectTargets(targets, files, ctx);
  if (got === FULL) return FULL;
  return got.map((s) => [s.target, s.files ? [...s.files.keys()].sort() : 'all']);
}

describe('selectTargets', () => {
  it('returns empty for no changed files and docs', () => {
    expect(pick([])).toEqual([]);
    expect(pick(['docs/README.md'])).toEqual([]);
  });

  it('selects only the e2e map guard for Playwright spec and helper changes', () => {
    for (const f of ['apps/fe/tests/page.spec.ts', 'apps/fe/tests/brand-new.spec.ts']) {
      expect(pick([f])).toEqual([[fe, ['src/e2e-affected.test.ts']]]);
    }
  });

  it('falls through a tsconfig alias that matches no file to the package exports', () => {
    expect(pick(['packages/ui/src/sw-activation.ts'])).toEqual([[fe, ['src/sw/register.test.ts']]]);
    expect(pick(['packages/ui/src/components/button.tsx'])).toEqual([
      [fe, ['src/button.test.tsx']],
    ]);
  });

  it('selects tests that scan declared directories, ignoring their repo-root reference', () => {
    expect(pick(['apps/gateway/src/mesh/peer.ts'])).toEqual([
      [app, ['src/boot.test.ts']],
      [mesh, ['src/mesh/peer.test.ts']],
    ]);
    expect(pick(['packages/ui/src/index.ts'])).toEqual([]);
  });

  it('selects the importers of a package when its package.json changes', () => {
    expect(pick(['packages/shared/package.json'])).toEqual([
      [shared, 'all'],
      [wsClient, ['src/canonical.test.ts', 'src/codec.test.ts']],
      [fe, ['src/e2e-affected.test.ts', 'src/page.test.tsx']],
      [ws, ['src/ws/tree.test.ts']],
    ]);
  });

  it('selects a changed test file alone', () => {
    const got = selectTargets(targets, ['apps/gateway/src/mesh/peer.test.ts'], ctx) as Selected[];
    expect(got).toEqual([
      { target: mesh, reasons: [], files: new Map([['src/mesh/peer.test.ts', '改动']]) },
    ]);
  });

  it('selects the tests that import a changed source file, with the chain as reason', () => {
    const got = selectTargets(targets, ['apps/gateway/src/ws/tree.ts'], ctx) as Selected[];
    expect(got.map((s) => [s.target, Object.fromEntries(s.files ?? [])])).toEqual([
      [wsClient, { 'src/canonical.test.ts': 'apps/gateway/src/ws/tree.ts' }],
      [ws, { 'src/ws/tree.test.ts': 'apps/gateway/src/ws/tree.ts' }],
    ]);
  });

  it('follows package subpath exports and tsconfig aliases at file grain', () => {
    expect(pick(['packages/shared/src/auth/key.ts'])).toEqual([
      [wsClient, ['src/canonical.test.ts']],
      [ws, ['src/ws/tree.test.ts']],
    ]);
  });

  it('follows the package entry, wildcard exports and the @/ alias', () => {
    expect(pick(['packages/shared/src/roles.ts'])).toEqual([
      [shared, ['src/roles.test.ts']],
      [wsClient, ['src/codec.test.ts']],
      [fe, ['src/e2e-affected.test.ts', 'src/page.test.tsx']],
    ]);
  });

  it('still resolves imports of a deleted file', () => {
    expect(pick(['apps/gateway/src/mesh/gone.ts'])).toEqual([
      [app, ['src/boot.test.ts']],
      [mesh, ['src/mesh/peer.test.ts']],
    ]);
  });

  it('selects tests that import a changed non-ts asset', () => {
    expect(pick(['apps/fe/src/style.css'])).toEqual([[fe, ['src/style.test.ts']]]);
  });

  it('runs all tests of a package whose preload imports the change', () => {
    const got = selectTargets(targets, ['packages/shared/src/env.ts'], ctx) as Selected[];
    expect(got.map((s) => [s.target, s.files])).toEqual([
      [mesh, undefined],
      [ws, undefined],
    ]);
    expect(got[0].reasons).toEqual([
      'packages/shared/src/env.ts → apps/gateway/test-preload.ts（包级配置）',
    ]);
  });

  it('runs all tests of a package on its package.json, bunfig, migrations or test env', () => {
    expect(pick(['packages/app/package.json'])).toEqual([[app, 'all']]);
    for (const f of [
      'apps/gateway/package.json',
      'apps/gateway/drizzle/0001.sql',
      'env/test.env',
    ]) {
      expect(pick([f])).toEqual([
        [mesh, 'all'],
        [ws, 'all'],
      ]);
    }
  });

  it('returns FULL for root lockfile, root config, preloads and the runner itself', () => {
    for (const f of [
      'bun.lock',
      'package.json',
      'biome.json',
      'tsconfig.json',
      'bunfig.toml',
      'scripts/test/preload.ts',
      'scripts/test/kdf-preload.ts',
      'scripts/test/memory-db-preload.ts',
      'scripts/ci/unit-tests.ts',
      'scripts/ci/unit-select.ts',
      'scripts/ci/unit-graph.ts',
      'scripts/ci/unit-run.ts',
    ]) {
      expect(pick([f])).toBe(FULL);
    }
  });

  it('treats runner test files and other ci scripts as ordinary files', () => {
    expect(pick(['scripts/ci/unit-select.test.ts'])).toEqual([]);
    expect(pick(['scripts/ci/sensitive-content.ts'])).toEqual([
      [ciScripts, ['scripts/ci/sensitive-content.test.ts']],
    ]);
  });
});

describe('formatSelection', () => {
  it('prints totals, selected files with their reason chain, and whole targets with reasons', () => {
    const out = formatSelection(
      [
        { target: app, reasons: ['packages/app/package.json（包级配置）'] },
        { target: mesh, reasons: [], files: new Map([['src/mesh/a.test.ts', 'x.ts → y.ts']]) },
      ],
      () => 5
    );
    expect(out).toBe(
      [
        '共 2 个目标，6 个测试文件：',
        '  packages/app: bun test src（全部 5 个文件）',
        '    原因：packages/app/package.json（包级配置）',
        '  apps/gateway: bun test src/mesh（1 个文件）',
        '    src/mesh/a.test.ts ← x.ts → y.ts',
      ].join('\n')
    );
  });
});
