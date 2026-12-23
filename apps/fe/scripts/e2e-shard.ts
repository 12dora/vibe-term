// 一个隔离的 e2e 分片，由 e2e-all.ts 拉起：
//   bun apps/fe/scripts/e2e-shard.ts <chromium|mesh> <i>/<n> <端口槽位> [playwright 参数…]
// 独占端口、tmux 目录、数据库、vite 缓存与产物目录，因此同一台机器、同一工作树里可以并行。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './e2e-affected.ts';
import { expectedBrowser, mapBrowser } from './e2e-browser.ts';
import { type JsonReport, encodeResult, summarize } from './e2e-report.ts';

const FE_DIR = join(ROOT, 'apps/fe');
// 固定在 /tmp：不同任务的 TMPDIR 各不相同，锁必须全机唯一
const MESH_LOCK = '/tmp/vibeterm-mesh-e2e.lock';
// run-e2e.ts 从起始端口往后最多试 20 个；两段都避开系统临时端口（32768 起）
const PORTS_PER_SLOT = 20;
const GATEWAY_PORT_BASE = 20_000;
const FE_PORT_BASE = 26_000;
export const PORT_SLOTS = 300;

export function shardPorts(slot: number): { gateway: number; fe: number } {
  const offset = (slot % PORT_SLOTS) * PORTS_PER_SLOT;
  return { gateway: GATEWAY_PORT_BASE + offset, fe: FE_PORT_BASE + offset };
}

function run(command: string[], env?: Record<string, string | undefined>): number {
  const [bin = '', ...args] = command;
  const result = spawnSync(bin, args, { cwd: FE_DIR, stdio: 'inherit', env });
  if (result.error) console.error(`!! ${bin}：${result.error.message}`);
  return result.status ?? 1;
}

function shardEnv(work: string, viteCache: string, slot: number) {
  const ports = shardPorts(slot);
  // TMUX：从 tmux 里启动时不能继承外层会话；CI：会打开失败重试，掩盖不稳定的用例
  const { TMUX: _tmux, CI: _ci, ...inherited } = process.env;
  const browsers = join(work, 'browsers');
  const mapped = mapBrowser(expectedBrowser(), browsers);
  return {
    ...inherited,
    ...(mapped ? { PLAYWRIGHT_BROWSERS_PATH: mapped } : {}),
    PLAYWRIGHT_JSON_OUTPUT_FILE: join(work, 'report.json'),
    TMUX_TMPDIR: work,
    VIBETERM_E2E_GATEWAY_PORT: String(ports.gateway),
    VIBETERM_E2E_FE_PORT: String(ports.fe),
    VIBETERM_E2E_DATABASE_URL: join(work, 'e2e.db'),
    VIBETERM_E2E_VITE_CACHE_DIR: viteCache,
  };
}

function runShard(project: string, shard: string, slot: number, passthrough: string[]): number {
  // mesh 的入口节点托管构建产物，不经 vite
  if (project === 'mesh' && run([process.execPath, 'run', 'build']) !== 0) return 1;
  const id = `${project}-${shard.replace('/', '-of-')}`;
  // 前缀尽量短：tmux 的 unix socket 路径有长度上限
  const work = mkdtempSync(join(tmpdir(), 'vt-e2e-'));
  const viteCache = join(FE_DIR, 'node_modules/.vite-e2e', `${id}-${slot}`);
  const env = shardEnv(work, viteCache, slot);
  // 多套 mesh 同时跑会互相抢占负载敏感的链路用例，全机串行
  const lock = project === 'mesh' && Bun.which('flock') ? ['flock', MESH_LOCK] : [];
  try {
    const code = run(
      [
        ...lock,
        process.execPath,
        'run',
        'scripts/run-e2e.ts',
        `--project=${project}`,
        `--shard=${shard}`,
        `--output=test-results/e2e-all/${id}`,
        '--pass-with-no-tests',
        ...passthrough,
        '--reporter=list,json',
      ],
      env
    );
    const report = env.PLAYWRIGHT_JSON_OUTPUT_FILE;
    if (existsSync(report)) {
      const result = summarize(JSON.parse(readFileSync(report, 'utf8')) as JsonReport);
      console.log(`\n${encodeResult(result)}`);
    }
    return code;
  } finally {
    spawnSync('tmux', ['-L', 'vibeterm-e2e', 'kill-server'], { env, stdio: 'ignore' });
    rmSync(work, { recursive: true, force: true });
    rmSync(viteCache, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [project = '', shard = '', slot = '', ...passthrough] = process.argv.slice(2);
  process.exit(runShard(project, shard, Number(slot), passthrough));
}
