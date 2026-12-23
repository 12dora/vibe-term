// Playwright 只认自己锁定版本的浏览器构建；机器上只有别的版本时，在临时目录里按它期望的路径
// 放一个转发脚本，指向版本最接近的已装构建。只读取浏览器目录，不下载、不改动它。
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';

export type Executable = { directory: string; path: string };

// 不同架构 / 版本的构建里可执行文件名不一致
const HEADLESS_SHELL_NAMES = ['chrome-headless-shell', 'headless_shell'];

/** `<name>-<revision>` 目录里版本最接近 wanted 的一个；相同距离取较新的。 */
export function closestBuild(entries: readonly string[], wanted: string): string | null {
  const [, name = '', revision = ''] = wanted.match(/^(.+)-(\d+)$/) ?? [];
  const target = Number(revision);
  const builds = entries
    .map((entry) => ({ entry, match: entry.match(/^(.+)-(\d+)$/) }))
    .filter(({ match }) => name !== '' && match?.[1] === name)
    .map(({ entry, match }) => ({ entry, revision: Number(match?.[2]) }))
    .sort(
      (a, b) =>
        Math.abs(a.revision - target) - Math.abs(b.revision - target) || b.revision - a.revision
    );
  return builds[0]?.entry ?? null;
}

function findBinary(buildDir: string): string | null {
  for (const sub of readdirSync(buildDir)) {
    for (const name of HEADLESS_SHELL_NAMES) {
      const path = join(buildDir, sub, name);
      if (existsSync(path)) return path;
    }
  }
  return null;
}

/** 期望的构建已安装时返回 null；否则在 outDir 建好映射并返回它（用作 PLAYWRIGHT_BROWSERS_PATH）。 */
export function mapBrowser(expected: Executable, outDir: string): string | null {
  if (existsSync(expected.path)) return null;
  const installed = dirname(expected.directory);
  const entries = existsSync(installed) ? readdirSync(installed) : [];
  const wanted = basename(expected.directory);
  const build = closestBuild(entries, wanted);
  const binary = build ? findBinary(join(installed, build)) : null;
  if (!build || !binary) {
    throw new Error(
      `没有可用的 Chromium（需要 ${wanted}）：先在 apps/fe 运行 bunx playwright install chromium`
    );
  }
  const shim = join(outDir, wanted, relative(expected.directory, expected.path));
  mkdirSync(dirname(shim), { recursive: true });
  writeFileSync(shim, `#!/bin/sh\nexec "${binary}" "$@"\n`);
  chmodSync(shim, 0o755);
  writeFileSync(join(outDir, wanted, 'INSTALLATION_COMPLETE'), '');
  for (const entry of entries) {
    if (entry.startsWith('ffmpeg-')) symlinkSync(join(installed, entry), join(outDir, entry));
  }
  console.log(`[e2e] 未安装 ${wanted}，改用 ${build}`);
  return outDir;
}

/** 当前 Playwright 期望的 headless Chromium。 */
export function expectedBrowser(): Executable {
  const fromTest = createRequire(createRequire(import.meta.url).resolve('@playwright/test'));
  const fromPlaywright = createRequire(fromTest.resolve('playwright'));
  const { registry } = fromPlaywright('playwright-core/lib/server') as {
    registry: {
      findExecutable(name: string): { directory: string; executablePath(): string };
    };
  };
  const found = registry.findExecutable('chromium-headless-shell');
  return { directory: found.directory, path: found.executablePath() };
}
