// 识别并停用另外登记的 launchd job：它们也拉起本安装的 run.sh，会与官方注册抢端口，
// 升级时也停不下来。
import { readdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { t } from '../i18n';
import { quotePosixShellArg } from './install';
import type { LaunchdDomain } from './platform';
import {
  bootoutLaunchdJob,
  bootstrapLaunchd,
  isLaunchdJobLoaded,
  waitForLaunchdUnloaded,
} from './service-launchd';
import {
  LAUNCH_DAEMONS_DIR,
  agentsPlistPath,
  plistLabel,
  plistRunsScript,
} from './service-launchd-plist';
import {
  createPrivilegedRuntime,
  expectSuccess,
  readTextOrNull,
  runQuiet,
} from './service-privilege';
import type { ServiceDeps } from './service-types';

export interface ForeignLaunchdJob {
  label: string;
  path: string;
  domain: LaunchdDomain;
}

async function readPlistXml(path: string, deps?: ServiceDeps): Promise<string | null> {
  const content = await readTextOrNull(path);
  if (!content?.startsWith('bplist')) return content;
  const runtime = createPrivilegedRuntime('launchd', deps);
  const result = await runQuiet(runtime, 'plutil', ['-convert', 'xml1', '-o', '-', path]);
  return result?.code === 0 ? result.stdout : null;
}

/** `ownPaths` 是本安装自己的注册文件，不算外来。 */
export async function findForeignLaunchdJobs(
  input: { runScriptPath: string; ownPaths: readonly string[] },
  deps?: ServiceDeps
): Promise<ForeignLaunchdJob[]> {
  const homeDir = deps?.homeDir ?? homedir();
  const places: [LaunchdDomain, string][] = [
    ['system', deps?.launchDaemonsDir ?? LAUNCH_DAEMONS_DIR],
    ['gui', dirname(agentsPlistPath('_', homeDir))],
  ];
  const found: ForeignLaunchdJob[] = [];
  for (const [domain, dir] of places) {
    const names = await readdir(dir).catch((): string[] => []);
    for (const name of names.filter((entry) => entry.endsWith('.plist')).sort()) {
      const path = join(dir, name);
      if (input.ownPaths.includes(path)) continue;
      const xml = await readPlistXml(path, deps);
      if (xml === null || !plistRunsScript(xml, input.runScriptPath, homeDir)) continue;
      found.push({ label: plistLabel(xml) ?? basename(name, '.plist'), path, domain });
    }
  }
  return found;
}

const disabledPath = (job: ForeignLaunchdJob): string => `${job.path}.disabled`;

export function foreignJobCommands(job: ForeignLaunchdJob): string {
  const sudo = job.domain === 'system' ? 'sudo ' : '';
  const target = job.domain === 'system' ? 'system/' : 'gui/$(id -u)/';
  const [from, to] = [job.path, disabledPath(job)].map(quotePosixShellArg);
  return `${sudo}launchctl bootout ${target}${quotePosixShellArg(job.label)}; ${sudo}mv ${from} ${to}`;
}

export function describeForeignJobs(jobs: readonly ForeignLaunchdJob[]): string {
  return jobs
    .map((job) =>
      t('service.launchd.foreignJob', {
        label: job.label,
        path: job.path,
        commands: foreignJobCommands(job),
      })
    )
    .join('\n');
}

async function moveJobFile(
  job: ForeignLaunchdJob,
  from: string,
  to: string,
  deps?: ServiceDeps
): Promise<void> {
  if (job.domain === 'gui') {
    await rename(from, to);
    return;
  }
  const runtime = createPrivilegedRuntime('launchd', deps);
  await expectSuccess(runtime, [runtime.bin('mv'), '-f', from, to]);
}

/** 停掉并停用一个外来 job；`onUndo` 在每步改动之前登记还原动作。 */
export async function disableForeignJob(
  job: ForeignLaunchdJob,
  onUndo: (undo: () => Promise<void>) => void,
  deps?: ServiceDeps
): Promise<void> {
  const scoped: ServiceDeps = { ...deps, launchdDomain: job.domain };
  const loaded = await isLaunchdJobLoaded(job.label, scoped);
  onUndo(async () => {
    if (loaded && !(await isLaunchdJobLoaded(job.label, scoped))) {
      await bootstrapLaunchd(job.path, scoped);
    }
  });
  await bootoutLaunchdJob(job.label, [job.path], scoped);
  await waitForLaunchdUnloaded([job.label], undefined, scoped);
  await moveJobFile(job, job.path, disabledPath(job), deps);
  onUndo(() => moveJobFile(job, disabledPath(job), job.path, deps));
}
