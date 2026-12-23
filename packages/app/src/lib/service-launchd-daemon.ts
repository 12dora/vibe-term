// system 域 LaunchDaemon 的落盘文件：归 root 的 plist 与免密 sudoers 规则。
// 只有 `vibeterm autostart` 与 `init --boot` 写它们；升级只读。
import { dirname, resolve } from 'node:path';
import { currentOsAccount } from '../../../shared/src/env/os-account';
import { t } from '../i18n';
import { pathExists } from './fs-utils';
import { createInstallLayout } from './install-layout';
import type { LaunchdDomain } from './platform';
import {
  buildLaunchDaemonPlist,
  buildLaunchdSudoers,
  daemonAccount,
  daemonPlistPath,
  daemonSudoersPath,
  plistRunsScript,
} from './service-launchd-plist';
import {
  type PrivilegedRuntime,
  assertSafeName,
  createPrivilegedRuntime,
  expectSuccess,
  readTextOrNull,
  resolveGroup,
  withStagedFile,
} from './service-privilege';
import type { ServiceDeps, ServiceInstallOptions } from './service-types';

type DaemonIdentity = Pick<ServiceInstallOptions, 'serviceName' | 'installDir'>;

const ROOT_OWNED = ['-o', 'root', '-g', 'wheel'];

export async function plannedDaemonPlist(
  options: ServiceInstallOptions,
  deps?: ServiceDeps
): Promise<string> {
  const group = await resolveGroup(createPrivilegedRuntime('launchd', deps), deps);
  return buildLaunchDaemonPlist(options, daemonAccount(group, deps));
}

/** 读本安装的 LaunchDaemon plist；没有返回 null，属于别的安装则报错，不去动它。 */
export async function readOwnedDaemonPlist(
  identity: DaemonIdentity,
  deps?: ServiceDeps
): Promise<string | null> {
  const path = daemonPlistPath(identity.serviceName, deps);
  const content = await readTextOrNull(path);
  if (content === null) return null;
  const { runScriptPath } = createInstallLayout(resolve(identity.installDir));
  if (!plistRunsScript(content, runScriptPath, deps?.homeDir)) {
    throw new Error(t('service.launchd.ownedByOther', { path }));
  }
  return content;
}

/** install-meta 缺失或损坏时，按磁盘上的 plist 判断本安装注册在哪个域。 */
export async function detectLaunchdDomain(
  identity: DaemonIdentity,
  deps?: ServiceDeps
): Promise<LaunchdDomain> {
  const plist = await readOwnedDaemonPlist(identity, deps).catch(() => null);
  return plist === null ? 'gui' : 'system';
}

function sudoersFor(serviceName: string, runtime: PrivilegedRuntime, deps?: ServiceDeps): string {
  return buildLaunchdSudoers({
    user: deps?.username ?? currentOsAccount().username,
    serviceName,
    launchctl: runtime.bin('launchctl'),
    plistPath: daemonPlistPath(serviceName, deps),
  });
}

/** 任何改动之前先校验规则；同时也是第一次提权，拿不到 sudo 就停在这里。 */
export async function checkDaemonSudoers(serviceName: string, deps?: ServiceDeps): Promise<void> {
  assertSafeName(serviceName);
  const runtime = createPrivilegedRuntime('launchd', deps);
  await withStagedFile(sudoersFor(serviceName, runtime, deps), (staged) =>
    expectSuccess(runtime, [runtime.bin('visudo'), '-cf', staged])
  );
}

export async function writeDaemonFiles(
  serviceName: string,
  plist: string,
  deps?: ServiceDeps
): Promise<void> {
  const runtime = createPrivilegedRuntime('launchd', deps);
  const install = runtime.bin('install');
  const sudoers = daemonSudoersPath(serviceName, deps);
  await withStagedFile(sudoersFor(serviceName, runtime, deps), async (staged) => {
    await expectSuccess(runtime, [runtime.bin('visudo'), '-cf', staged]);
    // 老系统上 /etc/sudoers.d 可能不存在。
    if (!(await pathExists(dirname(sudoers)))) {
      await expectSuccess(runtime, [install, '-d', '-m', '0755', ...ROOT_OWNED, dirname(sudoers)]);
    }
    await expectSuccess(runtime, [install, '-m', '0440', ...ROOT_OWNED, staged, sudoers]);
  });
  await withStagedFile(plist, (staged) =>
    expectSuccess(runtime, [
      install,
      '-m',
      '0644',
      ...ROOT_OWNED,
      staged,
      daemonPlistPath(serviceName, deps),
    ])
  );
}

/** plist 最后删：中途失败后重跑仍能看到它，把 sudoers 规则一并清掉。 */
export async function removeDaemonFiles(serviceName: string, deps?: ServiceDeps): Promise<void> {
  const plist = daemonPlistPath(serviceName, deps);
  const sudoers = daemonSudoersPath(serviceName, deps);
  if (!(await pathExists(plist)) && !(await pathExists(sudoers))) return;
  const runtime = createPrivilegedRuntime('launchd', deps);
  await expectSuccess(runtime, [runtime.bin('rm'), '-f', sudoers]);
  await expectSuccess(runtime, [runtime.bin('rm'), '-f', plist]);
}
