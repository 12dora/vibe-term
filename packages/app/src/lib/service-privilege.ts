// 系统级服务（OpenRC / launchd system 域）共用的提权执行器：root 直接执行；否则先 `sudo -n`，
// 需要密码时交互式 `sudo -v` 一次。
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../i18n';
import { type RunCommandResult, runCommand } from './process';
import type { ServiceDeps } from './service-types';

export class PrivilegeError extends Error {}

/** 决定提权提示用哪一组文案 */
export type PrivilegeScope = 'openrc' | 'launchd';

export const SUDOERS_DIR = '/etc/sudoers.d';

const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** 服务名与用户名会进 sudoers 与 root 执行的命令行，只允许没有特殊含义的字符。 */
export function isSafeServiceName(name: string): boolean {
  return SAFE_NAME.test(name);
}

export function assertSafeName(name: string): void {
  if (!SAFE_NAME.test(name)) throw new Error(t('service.invalidName', { name }));
}

// 固定 LC_ALL=C 后 sudo / sudo-rs 的认证失败文案（含 sudo-rs 的拒绝用语）。
const SUDO_AUTH_FAILURES = [
  /(?:a password|interactive authentication|a terminal) is required|no tty present/i,
  /is not allowed to (?:execute|run|authenticate)|is not in the sudoers file|may not run sudo/i,
  /I'm afraid I can't do that|no new privileges|effective uid is not 0/i,
];

// sudo 放行后被执行命令自己的输出：rc-service status 对已停服务返回 3，不存在的服务报 does not exist；
// launchctl bootstrap 对已加载的 job 报 Bootstrap failed / already bootstrapped。
const COMMAND_RAN =
  /\bstatus:|rc-service|does not exist|bootstrap failed|already (?:loaded|bootstrapped)/i;

export function isSudoAuthFailure(result: RunCommandResult): boolean {
  return result.code !== 0 && SUDO_AUTH_FAILURES.some((pattern) => pattern.test(result.stderr));
}

/** 以 root 执行或写进 sudoers 的命令只从固定系统目录解析，绝不读用户 PATH。 */
const SYSTEM_BIN_DIRS = ['/sbin', '/usr/sbin', '/bin', '/usr/bin'];

export function defaultResolveBin(name: string): string {
  for (const dir of SYSTEM_BIN_DIRS) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return join('/sbin', name);
}

export type PrivilegedRun = (argv: string[]) => Promise<RunCommandResult>;

export interface PrivilegedRuntime {
  run: NonNullable<ServiceDeps['run']>;
  privileged: PrivilegedRun;
  isRoot: boolean;
  bin: (name: string) => string;
  log: (message: string) => void;
  warn: (message: string) => void;
}

const SUDO_ENV = { LC_ALL: 'C', LANG: 'C' };

async function runSudo(
  run: PrivilegedRuntime['run'],
  argv: string[],
  denied: () => PrivilegeError
): Promise<RunCommandResult> {
  try {
    return await run('sudo', ['-n', ...argv], { env: { ...process.env, ...SUDO_ENV } });
  } catch {
    throw denied();
  }
}

/**
 * 免密规则是否就绪：`-k` 忽略缓存的 sudo 凭据，避免刚交互输过密码时误判；
 * 只有命令真正执行了（退出 0，或输出里能看到该命令自己的文案）才算可用。
 */
export async function probeNopasswd(
  run: PrivilegedRuntime['run'],
  argv: string[]
): Promise<boolean> {
  try {
    const result = await run('sudo', ['-n', '-k', ...argv], {
      env: { ...process.env, ...SUDO_ENV },
    });
    if (isSudoAuthFailure(result)) return false;
    return result.code === 0 || COMMAND_RAN.test(`${result.stdout}\n${result.stderr}`);
  } catch {
    return false;
  }
}

export function createPrivilegedRun(scope: PrivilegeScope, deps: ServiceDeps = {}): PrivilegedRun {
  const run = deps.run ?? runCommand;
  const euid = deps.euid ?? process.geteuid?.() ?? 0;
  const isInteractive = deps.isInteractive ?? (() => Boolean(process.stdin.isTTY));
  const log = deps.log ?? console.log;
  let escalated = false;
  return async (argv) => {
    if (euid === 0) return await run(argv[0], argv.slice(1));
    const denied = () =>
      new PrivilegeError(t(`service.${scope}.sudoRequired`, { command: argv.join(' ') }));
    const first = await runSudo(run, argv, denied);
    if (!isSudoAuthFailure(first)) return first;
    if (escalated || !isInteractive()) throw denied();
    log(`[service] ${t(`service.${scope}.sudoPrompt`)}`);
    const validate = await run('sudo', ['-v'], { stdio: 'inherit' }).catch(() => null);
    if (validate?.code !== 0) throw denied();
    escalated = true;
    const retry = await runSudo(run, argv, denied);
    if (isSudoAuthFailure(retry)) throw denied();
    return retry;
  };
}

export function createPrivilegedRuntime(
  scope: PrivilegeScope,
  deps: ServiceDeps = {}
): PrivilegedRuntime {
  const resolveBin = deps.resolveBin ?? defaultResolveBin;
  return {
    run: deps.run ?? runCommand,
    privileged: createPrivilegedRun(scope, deps),
    isRoot: (deps.euid ?? process.geteuid?.() ?? 0) === 0,
    bin: resolveBin,
    log: deps.log ?? console.log,
    warn: deps.warn ?? console.warn,
  };
}

export function commandDetail(result: RunCommandResult): string {
  return (result.stderr || result.stdout).trim();
}

export async function expectSuccess(
  runtime: PrivilegedRuntime,
  argv: string[]
): Promise<RunCommandResult> {
  const result = await runtime.privileged(argv);
  if (result.code !== 0) {
    throw new Error(
      t('service.commandFailed', { command: argv.join(' '), detail: commandDetail(result) })
    );
  }
  return result;
}

export async function runQuiet(
  runtime: PrivilegedRuntime,
  command: string,
  args: string[]
): Promise<RunCommandResult | null> {
  return await runtime.run(command, args).catch(() => null);
}

/**
 * 预先取得 sudo 授权：给了密码就经标准输入交给 `sudo -S -v` 一次，之后各步走缓存的 `sudo -n`。
 * 密码不进 argv、日志与错误文案。
 */
export async function authorizeSudo(runtime: PrivilegedRuntime, password?: string): Promise<void> {
  if (runtime.isRoot) return;
  if (password === undefined) {
    await expectSuccess(runtime, [runtime.bin('true')]);
    return;
  }
  const result = await runtime
    .run('sudo', ['-S', '-v'], { input: `${password}\n`, env: { ...process.env, ...SUDO_ENV } })
    .catch(() => null);
  if (result?.code !== 0) throw new PrivilegeError(t('service.sudoPasswordRejected'));
}

export async function readTextOrNull(path: string): Promise<string | null> {
  return await readFile(path, 'utf8').catch(() => null);
}

export async function withStagedFile<T>(
  content: string,
  fn: (path: string) => Promise<T>
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'vibeterm-service-'));
  const path = join(dir, 'staged');
  try {
    await writeFile(path, content, { mode: 0o644 });
    return await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => null);
  }
}

export async function resolveGroup(
  runtime: PrivilegedRuntime,
  deps?: ServiceDeps
): Promise<string> {
  if (deps?.groupName !== undefined) return deps.groupName;
  const result = await runQuiet(runtime, 'id', ['-gn']);
  return result?.code === 0 ? result.stdout.trim() : '';
}

/** sudoers.d 忽略文件名里带 `.` 的文件，换成 `_`。 */
export function sudoersFileName(prefix: string, serviceName: string): string {
  return `${prefix}${serviceName.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}
