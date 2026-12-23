// init 的服务注册部分：选服务管理器、macOS 开机启动的准备、启动与 install-meta 的服务字段。
import { t } from '../i18n';
import { createInstallLayout } from '../lib/install-layout';
import { detectInstallSource } from '../lib/install-source';
import { assertNoForeignJobs, assertNotRoot, switchLaunchdDomain } from '../lib/launchd-autostart';
import { type ServiceManagerKind, detectServiceManagerDetail } from '../lib/platform';
import { installService } from '../lib/service';
import { detectLaunchdDomain } from '../lib/service-launchd-daemon';
import { asBoolean } from '../lib/validate';
import type { InitConfig, InstallMeta, ParsedArgs } from '../types';
import { authorizeBootSetup, readSudoPassword } from './autostart';

export function assertBootFlags(flags: ParsedArgs['flags']): void {
  if (flags.boot !== true) return;
  const conflict = asBoolean(flags['no-service'])
    ? '--no-service'
    : asBoolean(flags.autostart) === false
      ? '--autostart false'
      : null;
  if (conflict) throw new Error(t('init.error.bootConflict', { flag: conflict }));
}

export async function resolveInitServiceManager(
  config: Pick<InitConfig, 'noService'>,
  detect: typeof detectServiceManagerDetail = detectServiceManagerDetail
): Promise<ServiceManagerKind> {
  if (config.noService) return 'none';
  const detection = await detect();
  if (detection.kind !== 'none') return detection.kind;
  if (detection.reason === 'openrc-not-booted') throw new Error(t('init.error.openrcNotBooted'));
  throw new Error(t('init.error.noServiceManager', { platform: process.platform }));
}

export function buildInitMeta(
  config: Pick<
    InitConfig,
    'serviceName' | 'autostart' | 'installDir' | 'noService' | 'linger' | 'boot'
  >,
  runtime: { cliVersion: string; bunPath: string; manager: ServiceManagerKind }
): InstallMeta {
  const launchd = !config.noService && runtime.manager === 'launchd';
  return {
    serviceName: config.serviceName,
    platform: process.platform,
    autostart: config.autostart,
    installDir: config.installDir,
    updatedAt: new Date().toISOString(),
    cliVersion: runtime.cliVersion,
    bunPath: runtime.bunPath,
    serviceMode: config.noService ? 'none' : 'managed',
    linger: config.linger,
    installSource: detectInstallSource(),
    serviceManager: config.noService ? 'none' : runtime.manager,
    launchdDomain: launchd ? (config.boot ? 'system' : 'gui') : undefined,
  };
}

export async function startInstalledRuntime(
  config: InitConfig,
  runScriptPath: string,
  manager: ServiceManagerKind
): Promise<void> {
  if (!config.noService) {
    const { serviceName, installDir, autostart, linger, force } = config;
    const options = { serviceName, installDir, runScriptPath, autostart, linger, force };
    if (manager === 'launchd' && config.boot) await switchLaunchdDomain('system', options);
    else await installService(options, { manager });
    return;
  }
  const { createDirectProcessControl, pidFilePath } = await import('../lib/upgrade-apply');
  await createDirectProcessControl({
    runScriptPath,
    pidPath: pidFilePath(config.installDir),
    installDir: config.installDir,
  }).start();
}

/**
 * `--boot` 在部署任何文件之前先确认能拿到 sudo、没有别的 job 拉着同一个 run.sh。
 * `--force` 重装原本就开机启动的安装时沿用该方式，不能再写一份 LaunchAgent。
 */
export async function prepareBootService(
  config: InitConfig,
  parsed: ParsedArgs,
  manager: ServiceManagerKind
): Promise<void> {
  if (manager !== 'launchd') {
    if (config.boot) console.log(`[vibeterm] ${t('autostart.linux')}`);
    return;
  }
  const { serviceName, installDir } = config;
  if (config.force && !config.boot) {
    config.boot = (await detectLaunchdDomain({ serviceName, installDir })) === 'system';
  }
  if (!config.boot) return;
  if (!config.autostart) {
    throw new Error(t('init.error.bootConflict', { flag: '--autostart false' }));
  }
  assertNotRoot();
  const { runScriptPath } = createInstallLayout(installDir);
  await assertNoForeignJobs({ serviceName, installDir, runScriptPath, autostart: true });
  await authorizeBootSetup(await readSudoPassword(parsed.flags), 'vibeterm init --boot');
}
