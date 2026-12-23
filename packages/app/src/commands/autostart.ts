// `vibeterm autostart boot|login|status`：macOS 上切换服务随开机还是随登录启动。
import { defaultInstallDir } from '../constants';
import { t } from '../i18n';
import { requireFlagValue } from '../lib/args';
import { pathExists } from '../lib/fs-utils';
import { quotePosixShellArg, writeInstallMeta } from '../lib/install';
import { type InstallLayout, createInstallLayout, resolveInstallDir } from '../lib/install-layout';
import { readJsonFile } from '../lib/json-file';
import {
  type LaunchdSwitchDeps,
  assertNoForeignJobs,
  assertNotRoot,
  foreignJobsOf,
  launchdDomainSettled,
  switchLaunchdDomain,
} from '../lib/launchd-autostart';
import type { LaunchdDomain } from '../lib/platform';
import { isInteractiveStdin, readStdinLine } from '../lib/prompt';
import { launchdControlReady, queryLaunchdStatus } from '../lib/service-launchd';
import { detectLaunchdDomain } from '../lib/service-launchd-daemon';
import { describeForeignJobs } from '../lib/service-launchd-foreign';
import { PrivilegeError, authorizeSudo, createPrivilegedRuntime } from '../lib/service-privilege';
import type { ServiceDeps, ServiceInstallOptions } from '../lib/service-types';
import { withUpgradeLock } from '../lib/upgrade-apply';
import { type HealthCheckFn, liveHealthUrl, pollHealthz } from '../lib/upgrade-health';
import { HEALTH_TIMEOUT_MS } from '../lib/upgrade-txn-preflight';
import { asString } from '../lib/validate';
import type { InstallMeta, ParsedArgs } from '../types';

export interface AutostartDeps extends LaunchdSwitchDeps {
  platform?: NodeJS.Platform;
  healthCheck?: HealthCheckFn;
  readStdinLine?: () => Promise<string>;
  isTTY?: boolean;
  log?: (message: string) => void;
}

interface AutostartContext {
  layout: InstallLayout;
  meta: InstallMeta;
  options: ServiceInstallOptions;
  deps: AutostartDeps;
  log: (message: string) => void;
}

/**
 * `--sudo-stdin` 读到的密码。标准输入是终端时不读：直接输入会回显，交给 sudo 自己询问。
 */
export async function readSudoPassword(
  flags: ParsedArgs['flags'],
  deps: Pick<AutostartDeps, 'readStdinLine' | 'isTTY'> = {}
): Promise<string | undefined> {
  if (flags['sudo-stdin'] !== true) return undefined;
  if (deps.isTTY ?? isInteractiveStdin()) return undefined;
  const line = await (deps.readStdinLine ?? readStdinLine)();
  if (!line) throw new Error(t('errors.validate.emptyField', { field: '--sudo-stdin' }));
  return line;
}

/** 动手之前先拿到 sudo 授权；没有终端又没给密码时报出该在终端执行的命令。 */
export async function authorizeBootSetup(
  password: string | undefined,
  command: string,
  service?: ServiceDeps
): Promise<void> {
  try {
    await authorizeSudo(createPrivilegedRuntime('launchd', service), password);
  } catch (err) {
    if (!(err instanceof PrivilegeError) || password !== undefined) throw err;
    throw new Error(t('autostart.needsSudo', { command }));
  }
}

async function loadContext(parsed: ParsedArgs, deps: AutostartDeps): Promise<AutostartContext> {
  const installDir = resolveInstallDir(
    asString(parsed.flags['install-dir']) || defaultInstallDir(deps.platform ?? process.platform)
  );
  const layout = createInstallLayout(installDir);
  if (!(await pathExists(layout.metaPath))) {
    throw new Error(t('upgrade.missingMeta', { path: layout.metaPath }));
  }
  const meta = await readJsonFile<InstallMeta>(layout.metaPath);
  if (meta.serviceMode === 'none') throw new Error(t('autostart.unmanaged'));
  const options = {
    serviceName: meta.serviceName,
    installDir,
    runScriptPath: layout.runScriptPath,
    autostart: true,
  };
  return { layout, meta, options, deps, log: deps.log ?? console.log };
}

const modeText = (domain: LaunchdDomain): string =>
  t(domain === 'system' ? 'autostart.mode.boot' : 'autostart.mode.login');

async function persistDomain(ctx: AutostartContext, domain: LaunchdDomain): Promise<void> {
  const { meta, deps } = ctx;
  await writeInstallMeta(ctx.layout, {
    ...meta,
    autostart: true,
    serviceManager: 'launchd',
    launchdDomain: domain,
    launchdSudoers:
      domain === 'system' ? await launchdControlReady(meta.serviceName, deps.service) : undefined,
    updatedAt: new Date().toISOString(),
  });
}

async function verifyHealth(ctx: AutostartContext, url: string, since: string): Promise<void> {
  const check = ctx.deps.healthCheck ?? pollHealthz;
  await check({ url, minStartedAt: since, timeoutMs: HEALTH_TIMEOUT_MS });
}

function terminalCommand(parsed: ParsedArgs, action: string): string {
  const installDir = asString(parsed.flags['install-dir']);
  const dir = installDir ? ` --install-dir ${quotePosixShellArg(installDir)}` : '';
  return `vibeterm autostart ${action}${dir}`;
}

async function switchTo(
  domain: LaunchdDomain,
  parsed: ParsedArgs,
  ctx: AutostartContext
): Promise<void> {
  const { options, deps } = ctx;
  const replace = requireFlagValue(parsed.flags, 'replace');
  const foreign = await foreignJobsOf(options, deps.service);
  if (foreign.length === 0 && (await launchdDomainSettled(domain, options, deps.service))) {
    await persistDomain(ctx, domain);
    ctx.log(`[vibeterm] ${t('autostart.unchanged', { mode: modeText(domain) })}`);
    return;
  }
  const url = await liveHealthUrl(options.installDir);
  if (!url) throw new Error(t('upgrade.healthFailed', { status: 'missing-env' }));
  // 外来 job 不需要密码就能判定，先于 sudo 报出来。
  await assertNoForeignJobs(options, deps.service, replace);
  const touchesSystem =
    domain === 'system' ||
    foreign.some((job) => job.domain === 'system') ||
    (await detectLaunchdDomain(options, deps.service)) === 'system';
  if (touchesSystem) {
    const password = await readSudoPassword(parsed.flags, deps);
    const command = terminalCommand(parsed, domain === 'system' ? 'boot' : 'login');
    await authorizeBootSetup(password, command, deps.service);
  }
  const since = new Date().toISOString();
  const verify = async (): Promise<void> => {
    await verifyHealth(ctx, url, since);
    await persistDomain(ctx, domain);
  };
  await switchLaunchdDomain(domain, options, { replace, verify }, deps);
  ctx.log(`[vibeterm] ${t('autostart.done', { mode: modeText(domain) })}`);
}

async function printStatus(ctx: AutostartContext): Promise<void> {
  const { options, meta, log } = ctx;
  const domain = meta.launchdDomain ?? 'gui';
  const service: ServiceDeps = { ...ctx.deps.service, launchdDomain: domain };
  const status = await queryLaunchdStatus(options.serviceName, options.installDir, {
    deps: service,
  });
  const yesNo = (value: boolean): string => t(value ? 'autostart.yes' : 'autostart.no');
  const mode = meta.autostart ? modeText(domain) : t('autostart.mode.off');
  log(`${t('autostart.status.mode')}: ${mode}`);
  log(`${t('autostart.status.registered')}: ${yesNo(status.installed)}`);
  log(`${t('autostart.status.running')}: ${yesNo(status.running)}`);
  if (domain === 'system') {
    const ready = await launchdControlReady(options.serviceName, service);
    log(`${t('autostart.status.sudoers')}: ${yesNo(ready)}`);
  }
  const foreign = await foreignJobsOf(options, service, domain);
  if (foreign.length > 0) log(describeForeignJobs(foreign));
}

export type AutostartAction = 'boot' | 'login' | 'status';

export async function runAutostart(
  action: AutostartAction,
  parsed: ParsedArgs,
  deps: AutostartDeps = {}
): Promise<void> {
  if ((deps.platform ?? process.platform) !== 'darwin') {
    (deps.log ?? console.log)(`[vibeterm] ${t('autostart.linux')}`);
    return;
  }
  const ctx = await loadContext(parsed, deps);
  if (action === 'status') {
    await printStatus(ctx);
    return;
  }
  assertNotRoot(deps.service);
  const domain: LaunchdDomain = action === 'boot' ? 'system' : 'gui';
  await withUpgradeLock(ctx.options.installDir, () => switchTo(domain, parsed, ctx));
}
