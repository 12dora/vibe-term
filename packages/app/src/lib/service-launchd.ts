// launchd 侧的服务注册：安装、bootout / bootstrap 与状态查询。
// 域由 `deps.launchdDomain` 决定：gui（登录后由 LaunchAgent 拉起）或 system（开机由 LaunchDaemon 拉起）。
//
// 改名期间同一台机器上可能同时存在两组注册：新 `com.vibeterm.<服务名>` 与旧 `com.tmex.<服务名>`，
// 服务名本身还可能从 `tmex` 迁到 `vibeterm`。装任何一组之前都要把另外几组拆干净，否则 KeepAlive
// 会把旧 run.sh 拉起来，两个实例抢同一个端口。
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { t } from '../i18n';
import { errorMessage } from './error-message';
import { ensureDir, pathExists, writeText } from './fs-utils';
import type { LaunchdDomain } from './platform';
import { type RunCommandResult, runCommand } from './process';
import {
  plannedDaemonPlist,
  readOwnedDaemonPlist,
  removeDaemonFiles,
} from './service-launchd-daemon';
import {
  agentsPlistPath,
  buildLaunchdPlist,
  buildLegacyLaunchdPlist,
  daemonPlistPath,
  daemonSudoersPath,
  guiPlistPaths,
  launchdDomainOf,
  launchdLabel,
  legacyLaunchdLabel,
  legacyLaunchdPlistPaths,
  localPlistPath,
} from './service-launchd-plist';
import { authorizeSudo, createPrivilegedRuntime, probeNopasswd } from './service-privilege';
import type {
  ServiceDeps,
  ServiceIdentityOptions,
  ServiceInstallOptions,
  ServiceStatus,
} from './service-types';

const UNLOAD_TIMEOUT_MS = 10_000;
const UNLOAD_POLL_MS = 100;

function currentUid(): string {
  return String(process.getuid?.() ?? 0);
}

export function launchdTarget(domain: LaunchdDomain): string {
  return domain === 'system' ? 'system' : `gui/${currentUid()}`;
}

/** 改动 job 的 launchctl 调用：system 域经 sudo，提权失败抛 PrivilegeError。 */
async function launchctl(args: string[], deps?: ServiceDeps): Promise<RunCommandResult> {
  if (launchdDomainOf(deps) === 'gui') return await (deps?.run ?? runCommand)('launchctl', args);
  const runtime = createPrivilegedRuntime('launchd', deps);
  return await runtime.privileged([runtime.bin('launchctl'), ...args]);
}

function plistPathsFor(serviceName: string, installDir?: string, deps?: ServiceDeps): string[] {
  if (launchdDomainOf(deps) === 'system') return [daemonPlistPath(serviceName, deps)];
  return guiPlistPaths(launchdLabel(serviceName), installDir, deps?.homeDir);
}

function uniqueNames(...names: (string | undefined)[]): string[] {
  return [...new Set(names.filter((name): name is string => Boolean(name)))];
}

/** 一个服务名在改名期间可能占用的两个 label；system 域是改名之后才有的，没有旧 label。 */
function labelsFor(serviceName: string, domain: LaunchdDomain = 'gui'): string[] {
  if (domain === 'system') return [launchdLabel(serviceName)];
  return [launchdLabel(serviceName), legacyLaunchdLabel(serviceName)];
}

/**
 * 先按 plist 路径 bootout（解除文件关联），再按 label 兜底。
 * 现网见过 plist 文件已被删、job 仍在 launchd 域里跑的机器：只按路径 bootout 会静默失败，
 * 旧进程继续占着端口，随后的 bootstrap 必然失败。
 * system 域只按 label，且没加载就不动手，避免无谓的 sudo。
 */
export async function bootoutLaunchdJob(
  label: string,
  paths: readonly string[],
  deps?: ServiceDeps
): Promise<void> {
  const target = launchdTarget(launchdDomainOf(deps));
  if (target === 'system') {
    if (await isLaunchdJobLoaded(label, deps))
      await launchctl(['bootout', `${target}/${label}`], deps);
    return;
  }
  for (const path of paths) {
    await launchctl(['bootout', target, path], deps).catch(() => null);
  }
  await launchctl(['bootout', `${target}/${label}`], deps).catch(() => null);
}

export async function isLaunchdJobLoaded(label: string, deps?: ServiceDeps): Promise<boolean> {
  const run = deps?.run ?? runCommand;
  const target = launchdTarget(launchdDomainOf(deps));
  const printed = await run('launchctl', ['print', `${target}/${label}`]).catch(() => null);
  return printed?.code === 0;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** bootout 是异步的：等到给定 label 都不在 launchd 域里才算停下，超时报错。 */
export async function waitForLaunchdUnloaded(
  labels: readonly string[],
  timeoutMs = UNLOAD_TIMEOUT_MS,
  deps?: ServiceDeps
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let loaded = false;
    for (const label of labels) {
      if (await isLaunchdJobLoaded(label, deps)) {
        loaded = true;
        break;
      }
    }
    if (!loaded) return;
    if (Date.now() >= deadline) {
      throw new Error(t('upgrade.serviceDidNotStop', { timeout: timeoutMs }));
    }
    await sleepMs(UNLOAD_POLL_MS);
  }
}

/** bootout 旧 label 并删除旧 plist。返回被删掉的 plist 路径（没有文件也照样 bootout）。 */
export async function removeLegacyLaunchdJob(
  serviceName: string,
  installDir?: string,
  deps?: ServiceDeps
): Promise<string[]> {
  // 测试必须注入 homeDir：默认会扫描真实 ~/Library/LaunchAgents 并删除生产 plist。
  const paths = legacyLaunchdPlistPaths(serviceName, installDir, deps?.homeDir);
  await bootoutLaunchdJob(legacyLaunchdLabel(serviceName), paths, deps);
  const removed: string[] = [];
  for (const path of paths) {
    if (!(await pathExists(path))) continue;
    await rm(path, { force: true }).catch(() => null);
    removed.push(path);
  }
  return removed;
}

/**
 * 拆掉除 keepLabel 之外的所有注册：两个 label 前缀 × 新旧两个服务名。
 * 正向安装 keepLabel 是 `com.vibeterm.<新名>`，因此会清掉 `com.tmex.<旧名>`；
 * 迁移回滚时 keepLabel 是 `com.tmex.<旧名>`，于是清掉的是 `com.vibeterm.<新名>`。
 */
export async function removeOtherLaunchdRegistrations(opts: {
  keepLabel: string;
  serviceNames: readonly string[];
  installDir?: string;
  deps?: ServiceDeps;
}): Promise<string[]> {
  const removed: string[] = [];
  for (const name of uniqueNames(...opts.serviceNames)) {
    for (const label of labelsFor(name)) {
      if (label === opts.keepLabel) continue;
      const paths = guiPlistPaths(label, opts.installDir, opts.deps?.homeDir);
      await bootoutLaunchdJob(label, paths, opts.deps);
      for (const path of paths) {
        if (!(await pathExists(path))) continue;
        await rm(path, { force: true }).catch(() => null);
        removed.push(path);
      }
    }
  }
  return removed;
}

export async function bootstrapLaunchd(targetPath: string, deps?: ServiceDeps): Promise<void> {
  const target = launchdTarget(launchdDomainOf(deps));
  const bootstrap = await launchctl(['bootstrap', target, targetPath], deps);
  if (bootstrap.code !== 0) {
    throw new Error(
      t('service.launchd.bootstrapFailed', {
        detail: bootstrap.stderr || bootstrap.stdout,
      })
    );
  }
}

async function installPlist(opts: {
  options: ServiceInstallOptions;
  label: string;
  content: string;
  deps?: ServiceDeps;
}): Promise<void> {
  const { options, label, deps } = opts;
  const agents = agentsPlistPath(label, deps?.homeDir);
  const local = localPlistPath(label, options.installDir);
  const targetPath = options.autostart ? agents : local;

  await removeOtherLaunchdRegistrations({
    keepLabel: label,
    serviceNames: [options.serviceName, options.legacyServiceName ?? ''],
    installDir: options.installDir,
    deps,
  });

  if (options.autostart) await ensureDir(dirname(agents));
  await writeText(targetPath, opts.content);
  // 同一 label 可能已在域里（上一次安装或崩溃残留），bootstrap 前先拆掉两个位置的注册。
  await bootoutLaunchdJob(label, [agents, local], deps);
  await bootstrapLaunchd(targetPath, deps);
}

/**
 * 升级 / 回滚拉起 system 域的 job：plist 归 root，这里只用不重写。
 * 内容与当前模板不同，或文件不见了，都要用户在终端跑一次 `vibeterm autostart boot`。
 */
async function startRegisteredDaemon(
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  const existing = await readOwnedDaemonPlist(options, deps);
  if (existing === null) throw new Error(t('service.launchd.daemonMissing'));
  if (existing !== (await plannedDaemonPlist(options, deps))) {
    (deps?.log ?? console.log)(`[service] ${t('service.launchd.daemonOutdated')}`);
  }
  const label = launchdLabel(options.serviceName);
  await bootoutLaunchdJob(label, [], deps);
  await waitForLaunchdUnloaded([label], UNLOAD_TIMEOUT_MS, deps);
  await bootstrapLaunchd(daemonPlistPath(options.serviceName, deps), deps);
}

export async function installLaunchdService(
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  if (launchdDomainOf(deps) === 'system') {
    await startRegisteredDaemon(options, deps);
    return;
  }
  await installPlist({
    options,
    label: launchdLabel(options.serviceName),
    content: buildLaunchdPlist(options),
    deps,
  });
}

/**
 * 回滚安装迁移时把 launchd job 还原成旧 label：留着新 label 会让 1.1.x 的 CLI 找不到自己的 job，
 * 之后再升级会同时跑起两个实例抢端口。
 */
export async function installLegacyLabelledLaunchdService(
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  if (launchdDomainOf(deps) === 'system') {
    await startRegisteredDaemon(options, deps);
    return;
  }
  await installPlist({
    options,
    label: legacyLaunchdLabel(options.serviceName),
    content: buildLegacyLaunchdPlist(options),
    deps,
  });
}

export async function stopLaunchdService(
  serviceName: string,
  installDir?: string,
  opts?: ServiceIdentityOptions & { timeoutMs?: number }
): Promise<void> {
  if (installDir && launchdDomainOf(opts?.deps) === 'system') {
    // 升级重写不了归 root 的 plist：没有它，停下之后新旧版本都起不来。
    const plist = await readOwnedDaemonPlist({ serviceName, installDir }, opts?.deps);
    if (plist === null) throw new Error(t('service.launchd.daemonMissing'));
  }
  const labels: string[] = [];
  for (const name of uniqueNames(serviceName, opts?.legacyServiceName)) {
    for (const label of labelsFor(name, launchdDomainOf(opts?.deps))) {
      labels.push(label);
      const paths = guiPlistPaths(label, installDir, opts?.deps?.homeDir);
      await bootoutLaunchdJob(label, paths, opts?.deps);
    }
  }
  // launchctl bootout 可能先于进程退出返回；等到所有 label 都不在域里再交还控制权。
  await waitForLaunchdUnloaded(labels, opts?.timeoutMs ?? UNLOAD_TIMEOUT_MS, opts?.deps);
}

async function existingPlistPath(
  serviceName: string,
  installDir?: string,
  deps?: ServiceDeps
): Promise<string | null> {
  for (const path of plistPathsFor(serviceName, installDir, deps)) {
    if (await pathExists(path)) return path;
  }
  return null;
}

export async function startLaunchdService(
  serviceName: string,
  installDir?: string,
  deps?: ServiceDeps
): Promise<void> {
  const targetPath = await existingPlistPath(serviceName, installDir, deps);
  if (!targetPath) {
    throw new Error(t('service.launchd.bootstrapFailed', { detail: 'plist not found' }));
  }
  await bootstrapLaunchd(targetPath, deps);
}

export async function restartLaunchdService(
  serviceName: string,
  installDir?: string,
  deps?: ServiceDeps
): Promise<void> {
  const label = launchdLabel(serviceName);
  const target = launchdTarget(launchdDomainOf(deps));
  const kick = await launchctl(['kickstart', '-k', `${target}/${label}`], deps);
  if (kick.code === 0) return;

  const targetPath = await existingPlistPath(serviceName, installDir, deps);
  if (!targetPath) {
    throw new Error(t('service.launchd.bootstrapFailed', { detail: kick.stderr || kick.stdout }));
  }
  await bootoutLaunchdJob(label, [targetPath], deps);
  await waitForLaunchdUnloaded([label], UNLOAD_TIMEOUT_MS, deps);
  await bootstrapLaunchd(targetPath, deps);
}

function manualDaemonRemoval(serviceName: string, deps?: ServiceDeps): string {
  return [
    `sudo launchctl bootout system/${launchdLabel(serviceName)}`,
    `sudo rm -f ${daemonSudoersPath(serviceName, deps)} ${daemonPlistPath(serviceName, deps)}`,
  ].join('; ');
}

async function uninstallLaunchDaemon(
  serviceName: string,
  installDir?: string,
  deps?: ServiceDeps
): Promise<void> {
  const label = launchdLabel(serviceName);
  try {
    if (installDir) await readOwnedDaemonPlist({ serviceName, installDir }, deps);
    // 免密规则只够停服务、不够删文件：先拿到授权再停，拿不到就让服务照常运行。
    await authorizeSudo(createPrivilegedRuntime('launchd', deps));
    await bootoutLaunchdJob(label, [], deps);
    await waitForLaunchdUnloaded([label], UNLOAD_TIMEOUT_MS, deps);
    await removeDaemonFiles(serviceName, deps);
  } catch (err) {
    const commands = manualDaemonRemoval(serviceName, deps);
    throw new Error(t('service.launchd.uninstallManual', { commands, detail: errorMessage(err) }));
  }
}

export async function uninstallLaunchdService(
  serviceName: string,
  installDir?: string,
  deps?: ServiceDeps
): Promise<void> {
  if (launchdDomainOf(deps) === 'system') {
    await uninstallLaunchDaemon(serviceName, installDir, deps);
    return;
  }
  const paths = plistPathsFor(serviceName, installDir, deps);
  await bootoutLaunchdJob(launchdLabel(serviceName), paths, deps);
  for (const path of paths) {
    await rm(path, { force: true }).catch(() => null);
  }
  await removeLegacyLaunchdJob(serviceName, installDir, deps);
}

export async function queryLaunchdStatus(
  serviceName: string,
  installDir?: string,
  opts?: ServiceIdentityOptions
): Promise<ServiceStatus> {
  const domain = launchdDomainOf(opts?.deps);
  const plist = await existingPlistPath(serviceName, installDir, opts?.deps);
  const installed = plist !== null;

  const run = opts?.deps?.run ?? runCommand;
  const target = `${launchdTarget(domain)}/${launchdLabel(serviceName)}`;
  const printed = await run('launchctl', ['print', target]).catch(() => null);
  // 升级中途仍可能是改名前的 label（或改名前的服务名）在跑：只看新 label 会把「没停下」误判成「未运行」。
  const others = uniqueNames(serviceName, opts?.legacyServiceName)
    .flatMap((name) => labelsFor(name, domain))
    .filter((label) => label !== launchdLabel(serviceName));
  let running = printed?.code === 0;
  for (const label of others) {
    if (running) break;
    running = await isLaunchdJobLoaded(label, opts?.deps);
  }

  return {
    manager: 'launchd',
    installed,
    running,
    // 自启的 plist 排在第一位；gui 域落在安装目录里的那份不自启。
    autostartEnabled: installed && plist === plistPathsFor(serviceName, installDir, opts?.deps)[0],
    detail: installed
      ? running
        ? 'loaded'
        : (printed?.stderr || printed?.stdout || '').trim()
      : t('service.status.plistMissing'),
  };
}

/**
 * system 域：安装用户能否免密控制 job。规则里没有只读命令，用 bootstrap 探测——对已加载的 job
 * 它只会报错、没有副作用；job 没加载时不探测，按未就绪处理。
 */
export async function launchdControlReady(
  serviceName: string,
  deps?: ServiceDeps
): Promise<boolean> {
  const system: ServiceDeps = { ...deps, launchdDomain: 'system' };
  const runtime = createPrivilegedRuntime('launchd', system);
  if (runtime.isRoot) return true;
  if (!(await isLaunchdJobLoaded(launchdLabel(serviceName), system))) return false;
  const path = daemonPlistPath(serviceName, system);
  return await probeNopasswd(runtime.run, [runtime.bin('launchctl'), 'bootstrap', 'system', path]);
}

/** 迁移后残留的旧 label plist 路径（doctor 用），没有返回空数组。 */
export async function findLegacyLaunchdPlists(
  serviceNames: readonly string[],
  installDir?: string
): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  const found: string[] = [];
  for (const name of serviceNames) {
    for (const path of legacyLaunchdPlistPaths(name, installDir)) {
      if (await pathExists(path)) found.push(path);
    }
  }
  return found;
}
