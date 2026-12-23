// macOS 上把本安装的注册在「登录后启动」（gui 域）与「开机启动」（system 域）之间切换。
// 每一步改动前登记还原动作，任何一步失败就倒序还原成切换前的注册。
import { readFile } from 'node:fs/promises';
import { t } from '../i18n';
import { errorMessage } from './error-message';
import { writeText } from './fs-utils';
import type { LaunchdDomain } from './platform';
import {
  bootoutLaunchdJob,
  bootstrapLaunchd,
  installLaunchdService,
  isLaunchdJobLoaded,
  launchdControlReady,
  launchdTarget,
  queryLaunchdStatus,
  uninstallLaunchdService,
  waitForLaunchdUnloaded,
} from './service-launchd';
import {
  checkDaemonSudoers,
  plannedDaemonPlist,
  readOwnedDaemonPlist,
  removeDaemonFiles,
  writeDaemonFiles,
} from './service-launchd-daemon';
import {
  type ForeignLaunchdJob,
  describeForeignJobs,
  disableForeignJob,
  findForeignLaunchdJobs,
} from './service-launchd-foreign';
import {
  daemonPlistPath,
  guiPlistPaths,
  launchdLabel,
  legacyLaunchdPlistPaths,
} from './service-launchd-plist';
import { createPrivilegedRuntime, readTextOrNull, runQuiet } from './service-privilege';
import type { ServiceDeps, ServiceInstallOptions } from './service-types';
import { type ServiceReleaseProbes, waitForServiceRelease } from './upgrade-process';

const RELEASE_TIMEOUT_MS = 20_000;

export interface LaunchdSwitchDeps {
  service?: ServiceDeps;
  probes?: ServiceReleaseProbes;
  portGraceMs?: number;
}

const inDomain = (domain: LaunchdDomain, deps?: ServiceDeps): ServiceDeps => ({
  ...deps,
  launchdDomain: domain,
});

/** 本安装自己的注册文件（含改名前的 label）；不给域就两个域都算。 */
function ownPlistPaths(
  options: ServiceInstallOptions,
  deps?: ServiceDeps,
  domain?: LaunchdDomain
): string[] {
  const { serviceName, installDir } = options;
  const gui = guiPlistPaths(launchdLabel(serviceName), installDir, deps?.homeDir);
  return [
    ...(domain === 'gui' ? [] : [daemonPlistPath(serviceName, deps)]),
    ...(domain === 'system' ? [] : gui),
    ...legacyLaunchdPlistPaths(serviceName, installDir, deps?.homeDir),
  ];
}

/**
 * 切换前两个域里自己的注册都会被接管，不算外来；只做检查时给出安装所在的域，
 * 另一个域里残留的同名注册也要报出来。
 */
export async function foreignJobsOf(
  options: ServiceInstallOptions,
  deps?: ServiceDeps,
  domain?: LaunchdDomain
): Promise<ForeignLaunchdJob[]> {
  const ownPaths = ownPlistPaths(options, deps, domain);
  return await findForeignLaunchdJobs({ runScriptPath: options.runScriptPath, ownPaths }, deps);
}

/** 有外来 job 就报错并给出移除命令；`replace` 点名的那个除外。 */
export async function assertNoForeignJobs(
  options: ServiceInstallOptions,
  deps?: ServiceDeps,
  replace?: string
): Promise<ForeignLaunchdJob[]> {
  const jobs = await foreignJobsOf(options, deps);
  const blocking = jobs.filter((job) => job.label !== replace);
  if (blocking.length > 0) {
    throw new Error(t('autostart.foreignJobs', { jobs: describeForeignJobs(blocking) }));
  }
  return jobs;
}

interface DomainSnapshot {
  domain: LaunchdDomain;
  files: { path: string; content: string }[];
  loaded: boolean;
}

async function snapshotDomain(
  domain: LaunchdDomain,
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<DomainSnapshot> {
  const label = launchdLabel(options.serviceName);
  // system 域的文件属于别的安装时在这里报错，此刻还没有任何改动。
  if (domain === 'system') await readOwnedDaemonPlist(options, deps);
  const paths =
    domain === 'system'
      ? [daemonPlistPath(options.serviceName, deps)]
      : guiPlistPaths(label, options.installDir, deps?.homeDir);
  const files: DomainSnapshot['files'] = [];
  for (const path of paths) {
    const content = await readTextOrNull(path);
    if (content !== null) files.push({ path, content });
  }
  return { domain, files, loaded: await isLaunchdJobLoaded(label, inDomain(domain, deps)) };
}

async function restoreDomain(
  snapshot: DomainSnapshot,
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  const { serviceName } = options;
  const [first] = snapshot.files;
  for (const file of snapshot.files) {
    if ((await readTextOrNull(file.path)) === file.content) continue;
    if (snapshot.domain === 'system') await writeDaemonFiles(serviceName, file.content, deps);
    else await writeText(file.path, file.content);
  }
  const scoped = inDomain(snapshot.domain, deps);
  if (!snapshot.loaded || !first) return;
  if (await isLaunchdJobLoaded(launchdLabel(serviceName), scoped)) return;
  await bootstrapLaunchd(first.path, scoped);
}

async function unregister(
  domain: LaunchdDomain,
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  const { serviceName, installDir } = options;
  const scoped = inDomain(domain, deps);
  const label = launchdLabel(serviceName);
  if (domain === 'gui') {
    await uninstallLaunchdService(serviceName, installDir, scoped);
    await waitForLaunchdUnloaded([label], undefined, scoped);
    return;
  }
  await bootoutLaunchdJob(label, [], scoped);
  await waitForLaunchdUnloaded([label], undefined, scoped);
  await removeDaemonFiles(serviceName, scoped);
}

async function register(
  domain: LaunchdDomain,
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  if (domain === 'system') {
    await writeDaemonFiles(options.serviceName, await plannedDaemonPlist(options, deps), deps);
  }
  await installLaunchdService(options, inDomain(domain, deps));
}

async function undoAll(undo: (() => Promise<void>)[], cause: unknown): Promise<never> {
  const failures: string[] = [];
  for (const step of undo.reverse()) {
    await step().catch((err) => failures.push(errorMessage(err)));
  }
  const detail = errorMessage(cause);
  if (failures.length > 0) {
    throw new Error(t('autostart.restoreFailed', { detail, failures: failures.join('; ') }));
  }
  throw new Error(t('autostart.restored', { detail }));
}

/** 服务以安装用户的身份登记与运行；root 执行会把服务与 install-meta 都写成 root 的。 */
export function assertNotRoot(deps?: ServiceDeps): void {
  if (createPrivilegedRuntime('launchd', deps).isRoot) throw new Error(t('autostart.notAsRoot'));
}

async function assertDomainUsable(
  target: LaunchdDomain,
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<void> {
  if (target === 'system') {
    await checkDaemonSudoers(options.serviceName, deps);
    return;
  }
  const runtime = createPrivilegedRuntime('launchd', deps);
  const gui = await runQuiet(runtime, 'launchctl', ['print', launchdTarget('gui')]);
  if (gui?.code !== 0) throw new Error(t('autostart.noLoginSession'));
}

/**
 * 切换注册所在的域。`verify` 在新注册启动之后执行（健康检查与写 install-meta），
 * 它抛错同样触发还原。
 */
export async function switchLaunchdDomain(
  target: LaunchdDomain,
  options: ServiceInstallOptions,
  opts: { replace?: string; verify?: () => Promise<void> } = {},
  deps: LaunchdSwitchDeps = {}
): Promise<void> {
  const service = deps.service;
  assertNotRoot(service);
  const foreign = await assertNoForeignJobs(options, service, opts.replace);
  const snapshots = [
    await snapshotDomain('gui', options, service),
    await snapshotDomain('system', options, service),
  ];
  await assertDomainUsable(target, options, service);

  const released = (): Promise<void> =>
    waitForServiceRelease({
      installDir: options.installDir,
      timeoutMs: RELEASE_TIMEOUT_MS,
      probes: deps.probes,
      portGraceMs: deps.portGraceMs,
      log: service?.log,
    });
  const undo: (() => Promise<void>)[] = [];
  try {
    for (const job of foreign) {
      await disableForeignJob(job, (step) => undo.push(step), service);
    }
    for (const snapshot of snapshots) {
      if (snapshot.files.length === 0 && !snapshot.loaded) continue;
      undo.push(() => restoreDomain(snapshot, options, service));
      await unregister(snapshot.domain, options, service);
    }
    await released();
    undo.push(async () => {
      await unregister(target, options, service);
      await released();
    });
    await register(target, options, service);
    await opts.verify?.();
  } catch (err) {
    await undoAll(undo, err);
  }
}

/** 目标域已经是最新的注册、正在运行，且另一个域没有残留：不需要任何改动。 */
export async function launchdDomainSettled(
  target: LaunchdDomain,
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<boolean> {
  const { serviceName, installDir } = options;
  const other: LaunchdDomain = target === 'system' ? 'gui' : 'system';
  const wanted = await queryLaunchdStatus(serviceName, installDir, {
    deps: inDomain(target, deps),
  });
  const stale = await queryLaunchdStatus(serviceName, installDir, { deps: inDomain(other, deps) });
  if (!wanted.autostartEnabled || !wanted.running) return false;
  if (stale.installed || stale.running) return false;
  if (target === 'gui') return true;
  const current = await readFile(daemonPlistPath(serviceName, deps), 'utf8').catch(() => null);
  if (current !== (await plannedDaemonPlist(options, deps))) return false;
  return await launchdControlReady(serviceName, deps);
}
