// 霰弹门禁（克隆 / 值集 / 属主）：`bun run lint` 的最后一步，口径见 docs/development/code-conventions.md「霰弹门禁」。
// 独立版 scripts/vendor/shotgun-check.mjs 是 EasyUI 的原样拷贝，不要手改；这里只固定扫描范围。
// 用法：bun scripts/ci/shotgun.ts [--update]   --update 冻结存量（只在清理后收紧时用，基线只降不升）。
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

// 与复杂度门禁同口径：跳过 scripts / bench / vendor / 生成的 i18n / 构建资源 / drizzle 迁移。
const EXCLUDES = [
  '/scripts/',
  '/bench/',
  '/vendor/',
  '/resources/',
  '/drizzle/',
  '/Library/',
  '/i18n/locales/generated/',
  '/i18n/resources.ts',
  '/i18n/types.ts',
  '.integration.',
  '.bench.',
];

// 默认的测试文件判定之外，测试辅助文件（夹具 / harness / fake）也不扫。
const TEST_PATTERNS = [
  '/test-support/',
  '(?:^|/)test-(?:support|harness|fakes|utils?|helpers|db|context|clock|echo-server|link-stream|fixtures)\\.tsx?$',
  '-test-[a-z-]+\\.tsx?$',
  '-fixtures?\\.tsx?$',
  '(?:^|/)(?:fake-spawn|sdp-fake-ip|mock-chat-server)\\.tsx?$',
];

const args = [
  join(ROOT, 'scripts/vendor/shotgun-check.mjs'),
  '--targets',
  'apps',
  'packages',
  ...EXCLUDES.flatMap((fragment) => ['--exclude', fragment]),
  ...TEST_PATTERNS.flatMap((pattern) => ['--test-pattern', pattern]),
  ...process.argv.slice(2),
];

const result = spawnSync('node', args, { cwd: ROOT, stdio: 'inherit' });
process.exit(result.status ?? 2);
