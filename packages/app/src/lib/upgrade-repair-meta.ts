import type { InstallMeta } from '../types';
import { writeInstallMeta } from './install';
import { createInstallLayout } from './install-layout';
import { readJsonFile } from './json-file';
import { detectLaunchdDomain } from './service-launchd-daemon';
import { isServiceMode, refreshServiceMeta } from './service-manager-meta';
import type { ServiceDeps } from './service-types';
import { readRepairInstallMeta } from './upgrade-legacy';

export type RepairMetaOptions = {
  repairServiceName?: string;
  repairNoService?: boolean;
};

/** 域记录随 meta 一起丢了也不能猜成 gui：那会给开机启动的安装多写一份 LaunchAgent。 */
export async function withLaunchdDomain(
  meta: InstallMeta,
  installDir: string,
  deps?: ServiceDeps
): Promise<InstallMeta> {
  if (meta.platform !== 'darwin' || meta.serviceMode === 'none' || meta.launchdDomain) return meta;
  const { serviceName } = meta;
  return { ...meta, launchdDomain: await detectLaunchdDomain({ serviceName, installDir }, deps) };
}

export async function resolveRepairMeta(
  installDir: string,
  options: RepairMetaOptions = {},
  bunPath?: string
): Promise<{ meta: InstallMeta; rebuilt: boolean } | null> {
  const recovered = await readRepairInstallMeta(installDir, bunPath);
  if (!recovered?.rebuilt) return recovered;
  const raw = await readJsonFile<Partial<InstallMeta> | null>(
    createInstallLayout(installDir).metaPath
  ).catch(() => null);
  const serviceName =
    typeof raw?.serviceName === 'string' && raw.serviceName.trim()
      ? raw.serviceName
      : options.repairServiceName?.trim();
  const rawServiceMode = raw?.serviceMode;
  const serviceMode = isServiceMode(rawServiceMode)
    ? rawServiceMode
    : options.repairNoService
      ? 'none'
      : serviceName
        ? 'managed'
        : null;
  if (!serviceMode || (serviceMode === 'managed' && !serviceName)) {
    throw new Error(
      'install-meta.json service identity is unavailable. Retry upgrade --repair with ' +
        '--service-name <existing-service-name> for a managed service, or --no-service ' +
        'for an installation originally created without a service.'
    );
  }
  const meta: InstallMeta = {
    ...recovered.meta,
    serviceName: serviceName ?? recovered.meta.serviceName,
    serviceMode,
  };
  return { rebuilt: true, meta: await withLaunchdDomain(meta, installDir) };
}

export async function readInstallMeta(
  installDir: string,
  bunPath: string,
  deps: RepairMetaOptions,
  serviceName?: string
): Promise<InstallMeta | null> {
  const recovered = await resolveRepairMeta(installDir, deps, bunPath);
  if (!recovered) return null;
  return { ...recovered.meta, serviceName: serviceName ?? recovered.meta.serviceName };
}

export async function persistRepairMeta(
  installDir: string,
  bunPath: string,
  deps: RepairMetaOptions,
  log: (message: string) => void,
  serviceName?: string
): Promise<void> {
  const recovered = await resolveRepairMeta(installDir, deps, bunPath);
  if (!recovered?.rebuilt) return;
  const meta = { ...recovered.meta, serviceName: serviceName ?? recovered.meta.serviceName };
  await writeInstallMeta(createInstallLayout(installDir), {
    ...meta,
    ...(await refreshServiceMeta(meta)),
  });
  log(`install-meta.json rebuilt from current: ${recovered.meta.cliVersion}`);
}
