import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Outcome,
  type Shard,
  localJobs,
  parseArgs,
  planShards,
  shardCommand,
  summaryOf,
} from '../scripts/e2e-all.ts';
import { closestBuild, mapBrowser } from '../scripts/e2e-browser.ts';
import { type ShardResult, decodeResult, encodeResult, summarize } from '../scripts/e2e-report.ts';
import { PORT_SLOTS, shardPorts } from '../scripts/e2e-shard.ts';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibeterm-e2e-all-test-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MESH: Shard = { project: 'mesh', index: 1, total: 1 };
const GREEN: ShardResult = {
  passed: 3,
  failed: 0,
  flaky: 0,
  skipped: 1,
  failures: [],
  errors: [],
};

function outcome(result: ShardResult | null, code = 0): Outcome {
  return { shard: MESH, code, seconds: 1, result };
}

describe('参数与分片', () => {
  test('解析 --shards / --jobs 与 -- 之后的 playwright 参数', () => {
    expect(parseArgs([])).toEqual({ shards: 8, passthrough: [] });
    expect(parseArgs(['--shards=2', '--jobs', '3', '--', '-g', 'vim'])).toEqual({
      shards: 2,
      jobs: 3,
      passthrough: ['-g', 'vim'],
    });
    expect(() => parseArgs(['--shards', '0'])).toThrow('正整数');
    expect(() => parseArgs(['--what'])).toThrow('未知参数');
  });

  test('mesh 单独一片，其余按 N 片切分', () => {
    expect(planShards(2)).toEqual([
      MESH,
      { project: 'chromium', index: 1, total: 2 },
      { project: 'chromium', index: 2, total: 2 },
    ]);
  });

  test('本机并行度按 testq 授权数或核数折算，至少 1', () => {
    expect(localJobs(36, '6')).toBe(2);
    expect(localJobs(12, undefined)).toBe(4);
    expect(localJobs(2, undefined)).toBe(1);
  });

  test('有 testq 时每片单独排队，内层命令不变', () => {
    const inner = shardCommand(MESH, 7, ['-g', 'x'], false);
    expect(inner).toEqual(['bun', 'apps/fe/scripts/e2e-shard.ts', 'mesh', '1/1', '7', '-g', 'x']);
    const queued = shardCommand(MESH, 7, ['-g', 'x'], true);
    expect(queued.slice(0, 2)).toEqual(['testq', 'auto']);
    expect(queued.slice(queued.indexOf('--') + 1)).toEqual(inner);
  });

  test('不同槽位的端口段互不重叠，且低于系统临时端口', () => {
    const ports = Array.from({ length: PORT_SLOTS }, (_, slot) => shardPorts(slot));
    const starts = ports.flatMap(({ gateway, fe }) => [gateway, fe]).sort((a, b) => a - b);
    expect(starts.slice(1).every((port, i) => port - (starts[i] ?? 0) >= 20)).toBe(true);
    expect((starts.at(-1) ?? 0) + 20).toBeLessThan(32_768);
  });
});

describe('浏览器映射', () => {
  test('取版本最接近的同名构建', () => {
    const entries = ['chromium-1208', 'ffmpeg-1011', 'shell-1190', 'shell-1223', 'shell-1255'];
    expect(closestBuild(entries, 'shell-1208')).toBe('shell-1223');
    expect(closestBuild(entries, 'webkit-1')).toBeNull();
  });

  test('期望的构建已装则不映射；缺失时生成转发到已装构建的脚本', () => {
    const installed = join(tempDir(), 'browsers');
    const binary = join(installed, 'shell-9/any-platform/headless_shell');
    mkdirSync(join(installed, 'shell-9/any-platform'), { recursive: true });
    writeFileSync(binary, '#!/bin/sh\necho "real $1"\n');
    chmodSync(binary, 0o755);
    const present = { directory: join(installed, 'shell-9'), path: binary };
    expect(mapBrowser(present, join(tempDir(), 'out'))).toBeNull();

    const directory = join(installed, 'shell-5');
    const missing = { directory, path: join(directory, 'linux/shell') };
    const out = join(tempDir(), 'out');
    expect(mapBrowser(missing, out)).toBe(out);
    const run = spawnSync(join(out, 'shell-5/linux/shell'), ['ok'], { encoding: 'utf8' });
    expect(run.stdout).toBe('real ok\n');
  });

  test('一个可用构建都没有时给出安装命令', () => {
    const directory = join(tempDir(), 'none/shell-5');
    expect(() => mapBrowser({ directory, path: join(directory, 'x') }, tempDir())).toThrow(
      'playwright install'
    );
  });
});

describe('结果汇总', () => {
  test('从 JSON 报告收集嵌套 describe 里的失败用例，并能从日志里取回', () => {
    const spec = (title: string, status: 'expected' | 'unexpected') => ({
      title,
      file: 'a.spec.ts',
      line: 3,
      tests: [{ status }],
    });
    const result = summarize({
      suites: [
        { specs: [spec('ok', 'expected')], suites: [{ specs: [spec('坏', 'unexpected')] }] },
      ],
      errors: [{ message: 'boom\nstack' }],
      stats: { expected: 1, unexpected: 1, flaky: 0, skipped: 0 },
    });
    expect(result.failures).toEqual(['a.spec.ts:3 › 坏']);
    expect(result.errors).toEqual(['boom']);
    expect(decodeResult(`噪声\n${encodeResult(result)}\n尾巴`)).toEqual(result);
    expect(decodeResult('没有结果行')).toBeNull();
  });

  test('全绿退出 0；失败、没有产出结果、零用例都非 0', () => {
    const logOf = (): string => 'x.log';
    expect(summaryOf([outcome(GREEN)], logOf).code).toBe(0);
    const red = { ...GREEN, failed: 1, failures: ['a.spec.ts:3 › 坏'] };
    const failed = summaryOf([outcome(GREEN), outcome(red, 1)], logOf);
    expect(failed.code).toBe(1);
    expect(failed.text).toContain('a.spec.ts:3 › 坏');
    expect(summaryOf([outcome(GREEN), outcome(null, 0)], logOf).code).toBe(1);
    expect(summaryOf([outcome({ ...GREEN, passed: 0 })], logOf).code).toBe(1);
  });
});
