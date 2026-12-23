import type { InstallMeta, ServiceMode } from '../types';
import { type LaunchdDomain, type ServiceManagerKind, detectServiceManager } from './platform';
import { launchdControlReady } from './service-launchd';
import { openrcControlReady } from './service-openrc';

/**
 * 升级 / 修复落盘 install-meta 时补齐服务管理器：--no-service 安装记 none；已记录的托管管理器
 * 原样保留（换个会话探测可能失真，如没有 user bus 的 su 会话）；老 meta 缺这一项时才探测。
 */
export async function refreshServiceManager(
  meta: Pick<InstallMeta, 'serviceMode' | 'serviceManager'>,
  detect: () => Promise<ServiceManagerKind> = detectServiceManager
): Promise<ServiceManagerKind | undefined> {
  if (meta.serviceMode === 'none') return 'none';
  if (meta.serviceManager && meta.serviceManager !== 'none') return meta.serviceManager;
  const detected = await detect().catch((): ServiceManagerKind => 'none');
  return detected !== 'none' ? detected : meta.serviceManager;
}

export interface ServiceMetaDeps {
  detect?: () => Promise<ServiceManagerKind>;
  controlReady?: (serviceName: string) => Promise<boolean>;
}

/** 同时刷新免密控制是否就绪：网关据此判断系统级服务的节点能否无 TTY 自更新。 */
export async function refreshServiceMeta(
  meta: Pick<InstallMeta, 'serviceMode' | 'serviceManager' | 'serviceName' | 'launchdDomain'>,
  deps: ServiceMetaDeps = {}
): Promise<Pick<InstallMeta, 'serviceManager' | 'openrcSudoers' | 'launchdSudoers'>> {
  const serviceManager = await refreshServiceManager(meta, deps.detect);
  const openrc = serviceManager === 'openrc';
  const daemon = serviceManager === 'launchd' && meta.launchdDomain === 'system';
  if (!openrc && !daemon) {
    return { serviceManager, openrcSudoers: undefined, launchdSudoers: undefined };
  }
  const probe = openrc ? openrcControlReady : launchdControlReady;
  const ready = deps.controlReady ?? ((name: string) => probe(name));
  const allowed = await ready(meta.serviceName).catch(() => false);
  return {
    serviceManager,
    openrcSudoers: openrc ? allowed : undefined,
    launchdSudoers: daemon ? allowed : undefined,
  };
}

export function isServiceMode(value: unknown): value is ServiceMode {
  return value === 'none' || value === 'managed';
}

/** install-meta 记录的托管管理器与 launchd 域优先于现场探测；`none` / 缺省交给探测。 */
export function recordedManagerDeps(
  meta: Pick<InstallMeta, 'serviceManager' | 'launchdDomain'> | null | undefined
): { manager?: ServiceManagerKind; launchdDomain?: LaunchdDomain } {
  const manager = meta?.serviceManager;
  return {
    ...(manager && manager !== 'none' ? { manager } : {}),
    ...(meta?.launchdDomain ? { launchdDomain: meta.launchdDomain } : {}),
  };
}
