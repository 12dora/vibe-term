// `bun run test:e2e:all [--shards N] [--jobs N] [-- <playwright 参数>]`：全量 e2e。
// standalone 用例切成 N 片，mesh 用例单独一片；每片由 e2e-shard.ts 隔离执行。
// 有 testq 时每片各自排队（可能分到不同机器），否则在本机并行；--jobs 限制同时执行的片数。
// 最后只打印一份汇总。
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative } from 'node:path';
import { ROOT } from './e2e-affected.ts';
import { type ShardResult, decodeResult } from './e2e-report.ts';
import { PORT_SLOTS } from './e2e-shard.ts';

const DEFAULT_SHARDS = 8;
// 一片 = 浏览器 + gateway + vite，约占 3 核
const CORES_PER_SHARD = 3;
const LOG_DIR = join(ROOT, 'apps/fe/test-results/e2e-all-logs');

export type Options = { shards: number; jobs?: number; passthrough: string[] };
export type Shard = { project: 'chromium' | 'mesh'; index: number; total: number };
export type Outcome = { shard: Shard; code: number; seconds: number; result: ShardResult | null };

function positiveInteger(flag: string, raw: string | undefined): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} 需要正整数，收到 ${raw}`);
  return value;
}

export function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { shards: DEFAULT_SHARDS, passthrough: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const [name = '', inline] = (argv[i] ?? '').split(/=(.*)/s, 2);
    if (name === '--') {
      opts.passthrough = argv.slice(i + 1);
      break;
    }
    if (name === '--shards') opts.shards = positiveInteger(name, inline ?? argv[++i]);
    else if (name === '--jobs') opts.jobs = positiveInteger(name, inline ?? argv[++i]);
    else throw new Error(`未知参数：${argv[i]}`);
  }
  return opts;
}

/** mesh 排最前：它最慢，本机并行度不足时先开跑总时长最短。 */
export function planShards(count: number): Shard[] {
  const standalone = Array.from({ length: count }, (_, i): Shard => {
    return { project: 'chromium', index: i + 1, total: count };
  });
  return [{ project: 'mesh', index: 1, total: 1 }, ...standalone];
}

/** 本机并行度；外层已经拿到 testq 授权时按授权数折算，不再重复排队。 */
export function localJobs(cores: number, granted: string | undefined): number {
  return Math.max(1, Math.floor((Number(granted) || cores) / CORES_PER_SHARD));
}

export function shardCommand(
  shard: Shard,
  slot: number,
  passthrough: readonly string[],
  useTestq: boolean
): string[] {
  const command = ['bun', 'apps/fe/scripts/e2e-shard.ts', shard.project];
  command.push(`${shard.index}/${shard.total}`, String(slot), ...passthrough);
  if (!useTestq) return command;
  const queue = ['testq', 'auto', '--want', String(CORES_PER_SHARD), '--mem-per', '900'];
  return [...queue, '--label', `vibe-term e2e ${labelOf(shard)}`, '--', ...command];
}

function labelOf(shard: Shard): string {
  return `${shard.project} ${shard.index}/${shard.total}`;
}

function countsOf(result: ShardResult): string {
  const parts = [`通过 ${result.passed}`, `失败 ${result.failed}`, `跳过 ${result.skipped}`];
  if (result.flaky > 0) parts.push(`重试后通过 ${result.flaky}`);
  return parts.join('，');
}

function isFailed(outcome: Outcome): boolean {
  return outcome.code !== 0 || !outcome.result || outcome.result.failed > 0;
}

function describeFailure(outcome: Outcome, log: string): string[] {
  const lines = [`!! ${labelOf(outcome.shard)}（exit ${outcome.code}，日志 ${log}）`];
  if (!outcome.result) return [...lines, '   没有产出结果：分片未能跑完'];
  for (const text of [...outcome.result.failures, ...outcome.result.errors]) {
    lines.push(`   ✘ ${text}`);
  }
  return lines;
}

/** 汇总文本与退出码；一个用例都没跑到也算失败，防止过滤条件写错却报绿。 */
export function summaryOf(
  outcomes: readonly Outcome[],
  logOf: (shard: Shard) => string
): { text: string; code: number } {
  const total: ShardResult = {
    passed: 0,
    failed: 0,
    flaky: 0,
    skipped: 0,
    failures: [],
    errors: [],
  };
  for (const { result } of outcomes) {
    total.passed += result?.passed ?? 0;
    total.failed += result?.failed ?? 0;
    total.flaky += result?.flaky ?? 0;
    total.skipped += result?.skipped ?? 0;
  }
  const failed = outcomes.filter(isFailed);
  const lines = failed.flatMap((outcome) => describeFailure(outcome, logOf(outcome.shard)));
  const ran = total.passed + total.failed + total.flaky;
  if (ran === 0) lines.push('!! 没有执行任何用例');
  lines.push(`e2e 完成：${countsOf(total)}；${outcomes.length} 个分片，失败 ${failed.length} 个`);
  return { text: lines.join('\n'), code: failed.length > 0 || ran === 0 ? 1 : 0 };
}

function logPath(shard: Shard): string {
  return join(LOG_DIR, `${shard.project}-${shard.index}.log`);
}

function runShard(shard: Shard, command: string[]): Promise<Outcome> {
  const startedAt = performance.now();
  const [bin = '', ...args] = command;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const child = spawn(bin, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    const finish = (code: number): void => {
      const output = Buffer.concat(chunks).toString('utf8');
      writeFileSync(logPath(shard), output);
      const seconds = Math.round((performance.now() - startedAt) / 1000);
      const outcome = { shard, code, seconds, result: decodeResult(output) };
      const counts = outcome.result ? countsOf(outcome.result) : '没有产出结果';
      console.log(`[${labelOf(shard)}] ${counts}（${seconds}s，exit ${code}）`);
      resolve(outcome);
    };
    child.once('error', (error) => {
      chunks.push(Buffer.from(`${error.message}\n`));
      finish(1);
    });
    child.once('close', (code) => finish(code ?? 1));
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const shards = planShards(opts.shards);
  const useTestq = !process.env.TESTQ_WORKERS && Boolean(Bun.which('testq'));
  const jobs =
    opts.jobs ??
    (useTestq ? shards.length : localJobs(availableParallelism(), process.env.TESTQ_WORKERS));
  const firstSlot = Math.floor(Math.random() * PORT_SLOTS);
  mkdirSync(LOG_DIR, { recursive: true });
  console.log(
    `${shards.length} 个分片，${useTestq ? '经 testq 排队' : '在本机执行'}，最多同时 ${jobs} 个；日志在 ${relative(ROOT, LOG_DIR)}/`
  );
  const pending = shards.map((shard, i) => ({ shard, slot: firstSlot + i }));
  const outcomes: Outcome[] = [];
  const worker = async (): Promise<void> => {
    for (let next = pending.shift(); next; next = pending.shift()) {
      const command = shardCommand(next.shard, next.slot, opts.passthrough, useTestq);
      outcomes.push(await runShard(next.shard, command));
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, shards.length) }, worker));
  const summary = summaryOf(outcomes, (shard) => relative(ROOT, logPath(shard)));
  console.log(`\n${summary.text}`);
  process.exit(summary.code);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`!! ${error instanceof Error ? error.message : error}`);
    process.exit(2);
  });
}
