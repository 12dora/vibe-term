import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { DEFAULT_SERVICE_NAME, defaultInstallDir } from '../constants';
import { t } from '../i18n';
import { defaultShimDirs, removeVibeTermShims } from '../lib/cli-shim';
import { readEnvFile } from '../lib/env-file';
import { errorMessage } from '../lib/error-message';
import { pathExists, resolvePath } from '../lib/fs-utils';
import { createInstallLayout, resolveInstallDir } from '../lib/install-layout';
import { readJsonFile } from '../lib/json-file';
import { promptConfirm } from '../lib/prompt';
import { uninstallService } from '../lib/service';
import { recordedManagerDeps } from '../lib/service-manager-meta';
import { installStillServing } from '../lib/upgrade-process';
import { asBoolean, asString } from '../lib/validate';
import type { InstallMeta, ParsedArgs } from '../types';

/** install-meta 里决定用哪个服务管理器的字段 */
type RecordedManager = Pick<InstallMeta, 'serviceManager' | 'launchdDomain'>;

export type UninstallCommandDeps = {
  uninstallService?: (
    opts: { serviceName: string; installDir: string } & RecordedManager
  ) => Promise<void>;
  stillServing?: (installDir: string) => Promise<boolean>;
  removeShims?: (opts: { installDir: string }) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  argv1?: string;
  tmpdir?: () => string;
  log?: (message: string) => void;
  shimDirs?: { localBinDir: string; bunBinDir: string };
};

async function removeIfExists(path: string): Promise<void> {
  if (await pathExists(path)) {
    await rm(path, { recursive: true, force: true });
  }
}

function parseDelayMs(raw: string | boolean | undefined): number {
  if (typeof raw !== 'string') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function isInsideDir(target: string, root: string): boolean {
  const resolvedTarget = resolve(target);
  const resolvedRoot = resolve(root);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
}

function tempUninstallCopyRoot(argv1: string, tmp: string): string | null {
  const copyRoot = dirname(dirname(resolve(argv1)));
  if (!basename(copyRoot).startsWith('vibeterm-uninstall-')) return null;
  if (!isInsideDir(copyRoot, tmp)) return null;
  return copyRoot;
}

type UninstallPlan = {
  installDir: string;
  installLayout: ReturnType<typeof createInstallLayout>;
  serviceName: string;
  manager: RecordedManager;
  purge: boolean;
  removeService: boolean;
  removeProgram: boolean;
  removeEnv: boolean;
  removeDatabase: boolean;
  databasePath: string | undefined;
  log: (message: string) => void;
  deps: UninstallCommandDeps;
};

export async function runUninstall(
  parsed: ParsedArgs,
  deps: UninstallCommandDeps = {}
): Promise<void> {
  const installDir = resolveInstallDir(
    asString(parsed.flags['install-dir']) || defaultInstallDir(process.platform)
  );
  const installLayout = createInstallLayout(installDir);
  const yes = asBoolean(parsed.flags.yes) ?? false;
  const purge = asBoolean(parsed.flags.purge) ?? false;
  const delayMs = parseDelayMs(parsed.flags['delay-ms']);
  const log = deps.log ?? ((message: string) => console.error(`[vibeterm] uninstall: ${message}`));
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));

  let serviceName = asString(parsed.flags['service-name']) || DEFAULT_SERVICE_NAME;
  let manager: RecordedManager = {};
  if (await pathExists(installLayout.metaPath)) {
    const meta = await readJsonFile<InstallMeta>(installLayout.metaPath);
    serviceName = meta.serviceName;
    manager = { serviceManager: meta.serviceManager, launchdDomain: meta.launchdDomain };
  }

  const ask = async (message: string, defaultValue: boolean): Promise<boolean> => {
    if (yes) return defaultValue;
    return await promptConfirm({ nonInteractive: false }, message, defaultValue);
  };

  if (delayMs > 0) {
    log(`delay ${delayMs}ms`);
    await sleep(delayMs);
  }

  const removeService = await ask(t('uninstall.prompt.removeService'), true);
  const removeProgram = await ask(t('uninstall.prompt.removeProgram'), true);
  const removeEnv = await ask(t('uninstall.prompt.removeEnv'), purge);
  const removeDatabase = await ask(t('uninstall.prompt.removeDatabase'), purge);

  let databasePath: string | undefined;
  if (await pathExists(installLayout.envPath)) {
    const env = await readEnvFile(installLayout.envPath).catch(
      () => ({}) as Record<string, string>
    );
    databasePath = env.DATABASE_URL;
  }

  await executeUninstallPlan({
    installDir,
    installLayout,
    serviceName,
    manager,
    purge,
    removeService,
    removeProgram,
    removeEnv,
    removeDatabase,
    databasePath,
    log,
    deps,
  });

  const argv1 = deps.argv1 ?? process.argv[1];
  if (argv1) {
    await removeTempUninstallCopy(argv1, deps.tmpdir?.() ?? tmpdir(), log);
  }

  console.log(`[vibeterm] ${t('uninstall.done')}`);
  console.log(`- ${t('uninstall.summary.installDir')}: ${installLayout.installDir}`);
  console.log(`- ${t('uninstall.summary.serviceName')}: ${serviceName}`);
}

async function executeUninstallPlan(plan: UninstallPlan): Promise<void> {
  if (plan.removeService) await uninstallServiceStep(plan);
  if (plan.removeProgram) await removeProgramStep(plan);
  if (plan.removeEnv) {
    plan.log('env');
    await removeIfExists(plan.installLayout.envPath);
  }
  if (plan.removeDatabase) await removeDatabaseStep(plan);
  if (plan.purge) {
    plan.log('install-dir');
    await removeIfExists(plan.installLayout.installDir);
  }
}

async function uninstallServiceStep(plan: UninstallPlan): Promise<void> {
  plan.log('service');
  const uninstall =
    plan.deps.uninstallService ??
    ((opts: { serviceName: string; installDir: string } & RecordedManager) =>
      uninstallService(opts, recordedManagerDeps(opts)));
  try {
    await uninstall({
      serviceName: plan.serviceName,
      installDir: plan.installDir,
      ...plan.manager,
    });
  } catch (err) {
    plan.log(`service failed: ${errorMessage(err)}`);
    // 进程还在跑就删程序和数据库，会让它带着被删掉的文件继续写。
    const stillServing = plan.deps.stillServing ?? installStillServing;
    if (await stillServing(plan.installDir)) throw err;
  }
}

async function removeProgramStep(plan: UninstallPlan): Promise<void> {
  plan.log('files');
  const layout = plan.installLayout;
  await removeIfExists(layout.runtimeDir);
  await removeIfExists(layout.resourcesDir);
  await removeIfExists(layout.cliDir);
  await removeIfExists(layout.versionsDir);
  await removeIfExists(layout.currentLink);
  await removeIfExists(layout.stagingDir);
  await removeIfExists(layout.backupsDir);
  await removeIfExists(layout.journalPath);
  await removeIfExists(layout.lockPath);
  await removeIfExists(layout.runScriptPath);
  await removeIfExists(layout.metaPath);
  const removeShims =
    plan.deps.removeShims ??
    ((opts: { installDir: string }) =>
      removeVibeTermShims({
        installDir: opts.installDir,
        localBinDir: plan.deps.shimDirs?.localBinDir ?? defaultShimDirs()[0],
        bunBinDir: plan.deps.shimDirs?.bunBinDir ?? defaultShimDirs()[1],
      }));
  plan.log('shims');
  try {
    await removeShims({ installDir: plan.installDir });
  } catch (err) {
    plan.log(`shims failed: ${errorMessage(err)}`);
  }
}

async function removeDatabaseStep(plan: UninstallPlan): Promise<void> {
  plan.log('database');
  if (!plan.databasePath) return;
  const resolvedDb = isAbsolute(plan.databasePath)
    ? resolvePath(plan.databasePath)
    : resolve(plan.installDir, plan.databasePath);
  if (isInsideDir(resolvedDb, plan.installDir)) {
    await removeIfExists(resolvedDb);
    await removeIfExists(`${resolvedDb}-wal`);
    await removeIfExists(`${resolvedDb}-shm`);
  } else {
    plan.log(`skip database outside installDir: ${resolvedDb}`);
  }
}

async function removeTempUninstallCopy(
  argv1: string,
  tmp: string,
  log: (message: string) => void
): Promise<void> {
  const copyRoot = tempUninstallCopyRoot(argv1, tmp);
  if (!copyRoot) return;
  log('self-copy');
  await rm(copyRoot, { recursive: true, force: true }).catch(() => undefined);
}
