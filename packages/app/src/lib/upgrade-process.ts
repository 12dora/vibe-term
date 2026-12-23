import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { parsePidFileRecord } from '../../../shared/src/process/pid-file';
import { processCommandLine } from '../../../shared/src/process/process-identity';
import { t } from '../i18n';
import { readEnvFile } from './env-file';
import { writeTextAtomic } from './fs-utils';
import { liveHealthUrl } from './upgrade-health';
import { isPidAlive, processStartIdentity } from './upgrade-lock';

export { isPidAlive, processCommandLine };

export type UpgradeServiceControl = {
  stop: () => Promise<void>;
  start: () => Promise<void>;
  isRunning: () => Promise<boolean>;
};

export type PidRecord = {
  pid: number;
  identity?: string | null;
  runtimePath?: string;
};

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  message?: string
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleepMs(100);
  }
  throw new Error(message ?? `timed out after ${timeoutMs}ms`);
}

export async function waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
  await waitUntil(
    () => !isPidAlive(pid),
    timeoutMs,
    `pid ${pid} did not exit within ${timeoutMs}ms`
  );
}

export type KillPidProbes = {
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  assertOwned?: () => void;
  waitExit?: (pid: number, timeoutMs: number) => Promise<void>;
};

export async function killPidAndWait(
  pid: number,
  timeoutMs: number,
  probes: KillPidProbes = {}
): Promise<void> {
  const isAlive = probes.isAlive ?? isPidAlive;
  const kill =
    probes.kill ??
    ((target: number, signal: NodeJS.Signals) => {
      process.kill(target, signal);
    });
  const waitExit = probes.waitExit ?? waitForPidExit;
  const assertOwned = probes.assertOwned;

  const trySignal = (signal: NodeJS.Signals): 'gone' | 'signaled' => {
    if (!isAlive(pid)) return 'gone';
    if (assertOwned) {
      try {
        assertOwned();
      } catch (error) {
        if (!isAlive(pid)) return 'gone';
        throw error;
      }
    }
    if (!isAlive(pid)) return 'gone';
    try {
      kill(pid, signal);
    } catch {
      return 'gone';
    }
    return 'signaled';
  };

  if (trySignal('SIGTERM') === 'gone') return;
  try {
    await waitExit(pid, Math.min(timeoutMs, 10_000));
  } catch {
    if (trySignal('SIGKILL') === 'gone') return;
    await waitExit(pid, timeoutMs);
  }
}

/** `path` 是命令行里一个完整的参数（前后是空白或结尾），路径自身可以含空格。 */
function containsArgument(cmdline: string, path: string): boolean {
  for (let at = cmdline.indexOf(` ${path}`); at !== -1; at = cmdline.indexOf(` ${path}`, at + 1)) {
    const next = cmdline[at + 1 + path.length];
    if (next === undefined || /\s/.test(next)) return true;
  }
  return false;
}

export function cmdlineOwnsRuntime(
  cmdline: string | null | undefined,
  runtimePaths: string[]
): boolean {
  if (!cmdline) return false;
  const tokens = cmdline.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const exe = basename(tokens[0] ?? '');
  if (exe !== 'bun' && exe !== 'node') return false;
  const needles = new Set<string>();
  for (const path of runtimePaths) {
    if (!path) continue;
    needles.add(path);
    try {
      needles.add(realpathSync(path));
    } catch {
      // path may not exist yet (legacy layout before convert)
    }
  }
  // ps 给出的命令行没有引号：macOS 默认装在 `Application Support` 下，按空白切开就再也对不上。
  if ([...needles].some((path) => containsArgument(cmdline, path))) return true;
  for (const token of tokens.slice(1)) {
    try {
      if (needles.has(realpathSync(token))) return true;
    } catch {
      // token is not a resolvable path
    }
  }
  return false;
}

export function commandLineContains(pid: number, needle: string): boolean {
  const cmd = processCommandLine(pid);
  return Boolean(cmd && needle && cmd.includes(needle));
}

function withRealpath(path: string): string[] {
  const out = [path];
  try {
    const resolved = realpathSync(path);
    if (resolved !== path) out.push(resolved);
  } catch {
    // path may not exist yet (legacy layout before convert)
  }
  return out;
}

export function ownedRuntimePaths(installDir: string): string[] {
  return [
    ...withRealpath(join(installDir, 'current', 'runtime', 'server.js')),
    ...withRealpath(join(installDir, 'runtime', 'server.js')),
  ];
}

export function parsePidRecord(raw: string): PidRecord | null {
  return parsePidFileRecord(raw);
}

export function formatPidRecord(record: PidRecord): string {
  return `${JSON.stringify({
    pid: record.pid,
    identity: record.identity ?? processStartIdentity(record.pid),
    runtimePath: record.runtimePath,
  })}\n`;
}

export function readPidRecord(pidPath: string): PidRecord | null {
  try {
    return parsePidRecord(readFileSync(pidPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 新 run.sh 写 `vibeterm.pid`；升级过程中服务可能还是改名前的 run.sh（写 `tmex.pid`），
 * 新文件不存在时回退到旧名，否则会认不出正在运行的实例。
 */
export function pidFilePath(installDir: string): string {
  const current = join(installDir, 'vibeterm.pid');
  if (existsSync(current)) return current;
  const legacy = join(installDir, 'tmex.pid');
  return existsSync(legacy) ? legacy : current;
}

export function assertOwnedInstallProcess(opts: {
  pid: number;
  installDir: string;
  expectedIdentity?: string | null;
  commandLine?: string | null;
}): void {
  const { pid, installDir } = opts;
  if (!isPidAlive(pid)) {
    throw new Error(t('upgrade.pidNotOwned', { pid: String(pid), installDir }));
  }
  if (opts.expectedIdentity) {
    const live = processStartIdentity(pid);
    if (live !== null && live !== opts.expectedIdentity) {
      throw new Error(t('upgrade.pidNotOwned', { pid: String(pid), installDir }));
    }
    if (live !== null && live === opts.expectedIdentity) {
      return;
    }
  }
  const cmd = opts.commandLine === undefined ? processCommandLine(pid) : opts.commandLine;
  if (!cmdlineOwnsRuntime(cmd, ownedRuntimePaths(installDir))) {
    throw new Error(t('upgrade.pidNotOwned', { pid: String(pid), installDir }));
  }
}

export function hasLivePidFile(installDir: string): boolean {
  const record = readPidRecord(pidFilePath(installDir));
  return record !== null && isPidAlive(record.pid);
}

export function hasOwnedLivePidFile(installDir: string): boolean {
  const record = readPidRecord(pidFilePath(installDir));
  if (!record || !isPidAlive(record.pid)) return false;
  try {
    assertOwnedInstallProcess({
      pid: record.pid,
      installDir,
      expectedIdentity: record.identity,
    });
    return true;
  } catch {
    return false;
  }
}

/** 端口还有没有人在听：能 bind 上就说明没有。 */
export async function isPortBusy(port: number, host = '127.0.0.1'): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(true));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(false));
    });
  });
}

/** 网关忙时 `/healthz` 要先后等两次 tmux 探测，给足时间再下结论 */
const SERVING_PROBE_TIMEOUT_MS = 5_000;

/**
 * 这个安装的端口是不是仍由 VibeTerm 占着：应答带 status 与 version 即是。
 * 连上了却迟迟不答按「是」处理：误判成别的程序就会在活进程底下换掉数据库。
 */
export async function gatewayStillAnswers(
  installDir: string,
  timeoutMs = SERVING_PROBE_TIMEOUT_MS
): Promise<boolean> {
  const url = (await readListenAddress(installDir)) && (await liveHealthUrl(installDir));
  if (!url) return false;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json()) as { status?: unknown; version?: unknown } | null;
    return typeof body?.status === 'string' && typeof body.version === 'string';
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError';
  }
}

export type ServiceReleaseProbes = {
  portBusy?: (port: number, host: string) => Promise<boolean>;
  stillAnswers?: (installDir: string) => Promise<boolean>;
  ownedAlive?: (installDir: string) => boolean;
};

async function readListenAddress(
  installDir: string
): Promise<{ port: number; host: string } | null> {
  const env = await readEnvFile(join(installDir, 'app.env')).catch(() => null);
  const port = Number.parseInt(env?.GATEWAY_PORT ?? '', 10);
  if (!Number.isFinite(port) || port <= 0) return null;
  return { port, host: env?.VIBETERM_BIND_HOST || '127.0.0.1' };
}

/** 这个安装的网关是否还活着：pid 对得上，或它的端口仍由 VibeTerm 应答。 */
export async function installStillServing(installDir: string): Promise<boolean> {
  return hasOwnedLivePidFile(installDir) || (await gatewayStillAnswers(installDir));
}

/** 端口迟迟不放开时最多再等这么久，然后只警告不失败 */
export const PORT_RELEASE_GRACE_MS = 5_000;

/**
 * `launchctl bootout` / `systemctl stop` 可能先于进程真正退出返回。**硬条件**是自己的 pid 必须
 * 死透（服务是否还挂在管理器里由调用方先行确认）；端口释放只是尽力而为——端口可能被别的进程占着，
 * 那不该让停服流程失败，更不该因此拒绝回退迁移，只记一条警告，后面的健康检查自会暴露问题。
 */
export async function waitForServiceRelease(opts: {
  installDir: string;
  timeoutMs: number;
  probes?: ServiceReleaseProbes;
  log?: (message: string) => void;
  portGraceMs?: number;
}): Promise<void> {
  const ownedAlive = opts.probes?.ownedAlive ?? hasOwnedLivePidFile;
  await waitUntil(
    () => !ownedAlive(opts.installDir),
    opts.timeoutMs,
    t('upgrade.serviceDidNotStop', { timeout: opts.timeoutMs })
  );

  const listen = await readListenAddress(opts.installDir);
  if (!listen) return;
  const { port, host } = listen;
  const portBusy = opts.probes?.portBusy ?? isPortBusy;
  const grace = Math.max(0, Math.min(opts.portGraceMs ?? PORT_RELEASE_GRACE_MS, opts.timeoutMs));
  try {
    await waitUntil(async () => !(await portBusy(port, host)), grace);
  } catch {
    // pid 文件丢了或对不上时，还在应答的网关就是没停下的自己（例如由别的服务管理器拉着）：
    // 这时动数据库会把它正用着的文件换掉，必须在此中止。
    const stillAnswers = opts.probes?.stillAnswers ?? gatewayStillAnswers;
    if (await stillAnswers(opts.installDir)) {
      throw new Error(t('upgrade.serviceStillServing', { port }));
    }
    (opts.log ?? console.warn)(
      `[vibeterm] port ${port} is still in use after the service stopped; continuing`
    );
  }
}

const STOP_TIMEOUT_MS = 20_000;

/** 2.15.x 及更早的 run.sh 是 bash 脚本；升级回滚或 --repair 还原它时必须仍用 bash 启动。 */
export function runScriptInterpreter(runScriptPath: string): 'bash' | 'sh' {
  try {
    const firstLine = readFileSync(runScriptPath, 'utf8').split('\n', 1)[0] ?? '';
    return /^#!.*\bbash\b/.test(firstLine) ? 'bash' : 'sh';
  } catch {
    return 'sh';
  }
}

export function createDirectProcessControl(opts: {
  runScriptPath: string;
  pidPath: string;
  installDir: string;
  env?: NodeJS.ProcessEnv;
}): UpgradeServiceControl {
  const assertOwnedLive = (): PidRecord | null => {
    const record = readPidRecord(opts.pidPath);
    if (!record) return null;
    if (!isPidAlive(record.pid)) return record;
    assertOwnedInstallProcess({
      pid: record.pid,
      installDir: opts.installDir,
      expectedIdentity: record.identity,
    });
    return record;
  };

  return {
    async stop() {
      const record = assertOwnedLive();
      if (record && isPidAlive(record.pid)) {
        await killPidAndWait(record.pid, STOP_TIMEOUT_MS, {
          assertOwned: () => {
            assertOwnedInstallProcess({
              pid: record.pid,
              installDir: opts.installDir,
              expectedIdentity: record.identity,
            });
          },
        });
      }
      if (record && isPidAlive(record.pid)) {
        throw new Error(t('upgrade.serviceDidNotStop', { timeout: STOP_TIMEOUT_MS }));
      }
      // pid 文件可能早就丢了：端口还在应答就是没停下。
      await waitForServiceRelease({ installDir: opts.installDir, timeoutMs: STOP_TIMEOUT_MS });
      await rm(opts.pidPath, { force: true }).catch(() => null);
    },
    async start() {
      const child = spawn(runScriptInterpreter(opts.runScriptPath), [opts.runScriptPath], {
        detached: true,
        stdio: 'ignore',
        env: opts.env ?? process.env,
      });
      child.unref();
      if (child.pid) {
        const runtimePath = ownedRuntimePaths(opts.installDir)[0];
        await writeTextAtomic(
          opts.pidPath,
          formatPidRecord({
            pid: child.pid,
            identity: processStartIdentity(child.pid),
            runtimePath,
          })
        );
      }
    },
    async isRunning() {
      const record = readPidRecord(opts.pidPath);
      if (!record) return false;
      if (!isPidAlive(record.pid)) return false;
      assertOwnedInstallProcess({
        pid: record.pid,
        installDir: opts.installDir,
        expectedIdentity: record.identity,
      });
      return true;
    },
  };
}
