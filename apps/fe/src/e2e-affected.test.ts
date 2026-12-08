import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, expandSpecs, globMatch, listSpecs, selectSpecs } from '../scripts/e2e-affected.ts';
import { groupByProject, parseArgs } from '../scripts/e2e-changed.ts';
import { ENTRIES, IGNORED, SHARED_RUNTIME, SMOKE_SPECS } from '../tests/e2e-affected.ts';

function repoFiles(): string[] {
  const run = (args: string[]): string[] =>
    spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  return [...run(['ls-files']), ...run(['ls-files', '--others', '--exclude-standard'])];
}

const specs = listSpecs();
const files = repoFiles();
const names = (changed: string[]): string[] => [...selectSpecs(changed).keys()];

describe('e2e-affected map guard', () => {
  test('每个用例都被某条 entry 或冒烟集覆盖', () => {
    const covered = new Set([
      ...expandSpecs(SMOKE_SPECS, specs),
      ...ENTRIES.flatMap((entry) => expandSpecs(entry.specs, specs)),
    ]);
    expect(specs.filter((spec) => !covered.has(spec))).toEqual([]);
  });

  test('用例 glob 与冒烟集都至少匹配一个现有用例', () => {
    const patterns = [...SMOKE_SPECS, ...ENTRIES.flatMap((entry) => entry.specs)];
    expect(patterns.filter((p) => expandSpecs([p], specs).length === 0)).toEqual([]);
  });

  test('owners / shared / ignored glob 至少匹配一个现有文件', () => {
    const patterns = [
      ...ENTRIES.flatMap((entry) => entry.owners.map((o) => o.replace(/^!/, ''))),
      ...SHARED_RUNTIME,
      ...IGNORED,
    ];
    const dead = patterns.filter((p) => !files.some((file) => globMatch(p, file)));
    expect(dead).toEqual([]);
  });

  test('entry 名称唯一', () => {
    const entryNames = ENTRIES.map((entry) => entry.name);
    expect(new Set(entryNames).size).toBe(entryNames.length);
  });
});

describe('selectSpecs', () => {
  test('用例改动只选它自己', () => {
    expect(names(['apps/fe/tests/watch.spec.ts'])).toEqual(['watch.spec.ts']);
  });

  test('helper 改动选出所有（传递）导入它的用例', () => {
    const picked = names(['apps/fe/tests/helpers/site-theme.ts']);
    expect(picked).toContain('theme-broadcast.spec.ts');
    expect(picked).toContain('theme-notify-2031.spec.ts');
    expect(picked).not.toContain('watch.spec.ts');
    const viaChain = names(['apps/fe/tests/helpers/relay-boot-auth.ts']);
    expect(viaChain).not.toContain('watch.spec.ts');
  });

  test('fixture 经 URL 引用也能追到用例', () => {
    expect(names(['apps/fe/tests/fixtures/replay-tui-payload.sh'])).toEqual([
      'mesh-share-replay.spec.ts',
    ]);
  });

  test('源码按映射表选用例', () => {
    const picked = names(['packages/ghostty-terminal/src/canvas-renderer.ts']);
    expect(picked).toContain('terminal-hyperlinks.spec.ts');
    expect(picked).not.toContain('mesh-login.spec.ts');
    expect(names(['apps/gateway/src/ws/borsh-dispatcher.ts'])).toContain('ws-borsh-resize.spec.ts');
    expect(names(['apps/gateway/src/share/share-routes.ts'])).toEqual([
      'mesh-share-replay.spec.ts',
      'mesh-share.spec.ts',
    ]);
  });

  test('mesh 用例驱动的设置页与登录 / 安全面板选中对应 mesh 用例', () => {
    const cases: [string, string[]][] = [
      [
        'apps/fe/src/pages/settings/nodes/local-machine-card.tsx',
        ['mesh-local-card-menu.spec.ts', 'mesh-node-memory-limits.spec.ts', 'mesh-login.spec.ts'],
      ],
      [
        'apps/fe/src/pages/settings/nodes/memory-limits-section.tsx',
        ['mesh-node-memory-limits.spec.ts'],
      ],
      ['apps/fe/src/pages/settings/relay/relay-tab.tsx', ['mesh-local-card-shots.spec.ts']],
      [
        'apps/fe/src/pages/settings/remote-access/wizard.tsx',
        ['mesh-local-card-menu.spec.ts', 'mesh-login.spec.ts'],
      ],
      [
        'apps/fe/src/pages/settings/notifications/mesh-notification-card.tsx',
        ['mesh-notify.spec.ts'],
      ],
      [
        'apps/fe/src/pages/settings/share/share-tab.tsx',
        ['mesh-share.spec.ts', 'mesh-share-replay.spec.ts'],
      ],
      ['apps/fe/src/pages/SettingsPage.tsx', ['mesh-notify.spec.ts', 'mesh-share.spec.ts']],
      [
        'apps/fe/src/components/side-panels/account-security/passkey-section.tsx',
        ['mesh-passkey.spec.ts'],
      ],
      ['apps/fe/src/components/side-panels/side-panel-host.tsx', ['mesh-passkey.spec.ts']],
      ['apps/fe/src/pages/LoginPage.tsx', ['mesh-login.spec.ts', 'mesh-passkey.spec.ts']],
      [
        'apps/fe/src/components/page-layouts/components/app-sidebar.tsx',
        ['mesh-login.spec.ts', 'sidebar-rename.spec.ts'],
      ],
    ];
    for (const [file, expected] of cases) {
      expect(names([file])).toEqual(expect.arrayContaining(expected));
    }
  });

  test('settings 的 mesh 子页不会拖入无关的 mesh 用例', () => {
    const picked = names(['apps/fe/src/pages/settings/notifications/mesh-sink-toggle.ts']);
    expect(picked).toContain('mesh-notify.spec.ts');
    expect(
      picked.filter((spec) => spec.startsWith('mesh-') && spec !== 'mesh-notify.spec.ts')
    ).toEqual([]);
  });

  test('新增的分栏 / 终端滚轮用例被对应源码选中', () => {
    expect(names(['packages/ghostty-terminal/src/selection-model.ts'])).toContain(
      'terminal-wheel-alt-screen.spec.ts'
    );
    expect(names(['packages/terminal-ui/src/components/SplitTerminalArea.tsx'])).toContain(
      'split-selection-no-follow.spec.ts'
    );
    expect(names(['packages/stores/src/pane-route.ts'])).toContain(
      'split-selection-no-follow.spec.ts'
    );
  });

  test('owners 的 ! 排除生效', () => {
    const picked = names(['packages/stores/src/agent-state.ts']);
    expect(picked).toEqual(['agent-session.spec.ts', 'mobile-agent-watch.spec.ts']);
  });

  test('运行时共用文件选冒烟集，未映射源码也选冒烟集', () => {
    const smoke = [...SMOKE_SPECS].sort();
    expect(names(['apps/fe/src/main.tsx'])).toEqual(smoke);
    expect(names(['packages/ui/src/components/button.tsx'])).toEqual(smoke);
  });

  test('文档、单测与 tests 外无关文件不选任何用例', () => {
    expect(
      names([
        'docs/known-issues.md',
        'apps/gateway/src/mesh/forwarder.test.ts',
        'apps/fe/src/page-modules.test.ts',
        'scripts/ci/unit-select.ts',
        'apps/fe/tests/e2e-affected.ts',
        'apps/fe/scripts/e2e-changed.ts',
      ])
    ).toEqual([]);
  });

  test('已删除（或改名前）的 helper 仍选出导入它的用例', () => {
    const gone = join(ROOT, 'apps/fe/tests/helpers/site-theme.ts');
    const onDisk = (path: string) => path !== gone && existsSync(path) && statSync(path).isFile();
    const picked = [...selectSpecs(['apps/fe/tests/helpers/site-theme.ts'], onDisk).keys()];
    expect(picked).toContain('theme-broadcast.spec.ts');
  });

  test('已删除的用例不会被选中', () => {
    expect(names(['apps/fe/tests/removed-long-ago.spec.ts'])).toEqual([]);
  });
});

describe('e2e-changed CLI', () => {
  test('mesh 用例单独成组并带 mesh project', () => {
    const groups = groupByProject(
      selectSpecs(['packages/ghostty-terminal/src/a.ts', 'apps/fe/src/auth/x.ts'])
    );
    expect(groups.map((g) => g.project)).toEqual(['chromium', 'mesh']);
    expect(groups[1]?.specs.every((s) => s.startsWith('mesh-'))).toBe(true);
  });

  test('参数解析', () => {
    expect(parseArgs(['--list', '--base', 'origin/main', '--', '--headed'])).toEqual({
      list: true,
      base: 'origin/main',
      passthrough: ['--headed'],
    });
    expect(parseArgs(['--base=abc']).base).toBe('abc');
    expect(() => parseArgs(['--base'])).toThrow();
    expect(() => parseArgs(['--base', '--list'])).toThrow();
    expect(() => parseArgs(['--base=-x'])).toThrow();
    expect(() => parseArgs(['--nope'])).toThrow();
  });
});
