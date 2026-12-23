// doctor 的服务状态与「进程在、HTTP 卡死」提示；按 install-meta 记录的管理器给对应命令。
import { DEFAULT_SERVICE_NAME } from '../constants';
import { t } from '../i18n';
import { createInstallLayout } from '../lib/install-layout';
import { foreignJobsOf } from '../lib/launchd-autostart';
import { type ServiceManagerKind, detectServiceManager } from '../lib/platform';
import { getServiceStatus } from '../lib/service';
import { describeForeignJobs } from '../lib/service-launchd-foreign';
import { recordedManagerDeps } from '../lib/service-manager-meta';
import type { ServiceDeps } from '../lib/service-types';
import type { DoctorCheck, InstallMeta, ServiceMode } from '../types';

function serviceCheck(
  level: DoctorCheck['level'],
  message: string,
  detail?: string
): DoctorCheck[] {
  return [{ id: 'service', level, message, detail }];
}

export async function checkService(input: {
  serviceName: string;
  installDir: string;
  serviceManager?: ServiceManagerKind;
  serviceMode?: ServiceMode;
  launchdDomain?: InstallMeta['launchdDomain'];
}): Promise<DoctorCheck[]> {
  if (input.serviceMode === 'none') {
    return serviceCheck('pass', t('doctor.service.unmanaged'));
  }
  const status = await getServiceStatus(input.serviceName, input.installDir, {
    deps: recordedManagerDeps(input),
  });
  const { serviceName } = input;
  if (status.manager === 'none') {
    return serviceCheck('warn', t('doctor.service.noManager', { detail: status.detail || '' }));
  }
  if (!status.installed) {
    return serviceCheck('warn', t('doctor.service.notInstalled', { serviceName }), status.detail);
  }
  if (!status.running) {
    return serviceCheck('warn', t('doctor.service.notRunning', { serviceName }), status.detail);
  }
  return serviceCheck('pass', t('doctor.service.running', { serviceName }), status.detail);
}

/** macOS：别的 launchd job 也在拉起本安装的 run.sh，升级时停不下来，重启后抢端口。 */
export async function checkForeignLaunchdJobs(
  input: { serviceName: string; installDir: string } & Pick<InstallMeta, 'launchdDomain'>,
  deps?: ServiceDeps,
  platform: NodeJS.Platform = process.platform
): Promise<DoctorCheck[]> {
  if (platform !== 'darwin') return [];
  const { serviceName, installDir } = input;
  const { runScriptPath } = createInstallLayout(installDir);
  const options = { serviceName, installDir, runScriptPath, autostart: true };
  const jobs = await foreignJobsOf(options, deps, input.launchdDomain ?? 'gui');
  if (jobs.length === 0) return [];
  return [
    {
      id: 'service-foreign',
      level: 'warn',
      message: t('doctor.service.foreign'),
      detail: describeForeignJobs(jobs),
    },
  ];
}

export function loopStallCheck(input: {
  serviceRunning: boolean;
  timedOut: boolean;
  url: string;
  installDir: string;
  serviceManager?: ServiceManagerKind;
  serviceName?: string;
  launchdDomain?: InstallMeta['launchdDomain'];
}): DoctorCheck[] {
  if (!input.serviceRunning || !input.timedOut) return [];
  const key =
    input.serviceManager === 'openrc'
      ? 'doctor.health.loopStallOpenrc'
      : input.launchdDomain === 'system'
        ? 'doctor.health.loopStallDaemon'
        : 'doctor.health.loopStall';
  return [
    {
      id: 'loop-stall',
      level: 'fail',
      message: t(key, {
        url: input.url,
        installDir: input.installDir,
        serviceName: input.serviceName ?? DEFAULT_SERVICE_NAME,
      }),
    },
  ];
}

/** 只有确实卡死、且调用方没给出管理器时才现场探测。 */
export async function stallServiceManager(
  recorded: ServiceManagerKind | undefined,
  stalled: boolean,
  detect: () => Promise<ServiceManagerKind> = detectServiceManager
): Promise<ServiceManagerKind | undefined> {
  if (!stalled || recorded) return recorded;
  return await detect().catch(() => undefined);
}
