// launchctl / sudo / install / rm / mv 的假实现：所有路径都在临时目录里，
// 免密规则按写进 sudoers 文件的命令逐字比对。
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { RunCommandResult } from '../process';
import { plistLabel } from '../service-launchd-plist';
import type { ServiceDeps, ServiceInstallOptions } from '../service-types';

const ok = (stdout = ''): RunCommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string, code = 1): RunCommandResult => ({ code, stdout: '', stderr });

/** cached：凭据已缓存；rule：只有免密规则；password：需要密码。 */
export type SudoMode = 'cached' | 'rule' | 'password';

export interface FakeLaunchdOptions {
  sudo?: SudoMode;
  euid?: number;
  /** `sudo -S -v` 接受的密码 */
  password?: string;
  /** 有没有登录桌面（gui 域） */
  guiSession?: boolean;
  /** 返回非空时该命令失败 */
  failOn?: (argv: string[]) => string | null;
}

type Exec = (argv: string[]) => Promise<RunCommandResult>;

function createLaunchctl(loaded: Set<string>, gui: string, guiSession: boolean): Exec {
  const missing = fail('not found', 113);
  const actions: Record<string, Exec> = {
    print: async ([target]) => {
      const present = target === gui ? guiSession : loaded.has(target);
      return present ? ok() : missing;
    },
    kickstart: async ([, target]) => (loaded.has(target) ? ok() : missing),
    // 按路径 bootout 只解除文件关联，job 由随后的按 label 调用移除
    bootout: async ([target, path]) => (path || loaded.delete(target) ? ok() : missing),
    bootstrap: async ([domain, path]) => {
      const xml = await readFile(path, 'utf8').catch(() => null);
      if (xml === null) return fail('Bootstrap failed: 2: No such file');
      const job = `${domain}/${plistLabel(xml)}`;
      if (loaded.has(job)) return fail('Bootstrap failed: 5: Input/output error', 5);
      loaded.add(job);
      return ok();
    },
  };
  return async ([action, ...args]) => await actions[action](args);
}

function createBuiltin(launchctl: Exec, failOn: FakeLaunchdOptions['failOn']): Exec {
  return async (argv) => {
    const reason = failOn?.(argv);
    if (reason) return fail(reason);
    const [cmd, ...args] = argv;
    const name = basename(cmd);
    if (name === 'launchctl') return launchctl(args);
    if (name === 'install') await copyFile(args[args.length - 2], args[args.length - 1]);
    if (name === 'rm') await rm(args[1], { force: true });
    if (name === 'mv') await rename(args[1], args[2]);
    return ok();
  };
}

function createSudo(ctx: {
  builtin: Exec;
  state: { sudo: SudoMode };
  ruleFile: string;
  password?: string;
}): (args: string[], input?: string) => Promise<RunCommandResult> {
  const denied = fail('sudo: a password is required');
  const ruleAllows = async (argv: string[]): Promise<boolean> => {
    const rule = await readFile(ctx.ruleFile, 'utf8').catch(() => '');
    const allowed = rule.split('NOPASSWD: ')[1]?.trim().split(', ') ?? [];
    return allowed.includes(argv.join(' '));
  };
  return async (args, input) => {
    if (args[0] === '-v') return denied;
    if (args[0] === '-S') {
      if (input !== `${ctx.password}\n`) return fail('sudo: no password was provided');
      ctx.state.sudo = 'cached';
      return ok();
    }
    const ignoreCache = args[1] === '-k';
    const argv = args.slice(ignoreCache ? 2 : 1);
    const cached = ctx.state.sudo === 'cached' && !ignoreCache;
    return cached || (await ruleAllows(argv)) ? ctx.builtin(argv) : denied;
  };
}

function recordRuns(builtin: Exec, sudo: ReturnType<typeof createSudo>) {
  const calls: string[] = [];
  const inputs: (string | undefined)[] = [];
  const run = (async (command: string, args: string[], opts?: { input?: string }) => {
    calls.push([command, ...args].join(' '));
    inputs.push(opts?.input);
    return command === 'sudo' ? sudo(args, opts?.input) : builtin([command, ...args]);
  }) as NonNullable<ServiceDeps['run']>;
  return { run, calls, inputs };
}

export async function fakeLaunchd(options: FakeLaunchdOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vibeterm-launchd-test-'));
  const home = join(root, 'home');
  const daemons = join(root, 'LaunchDaemons');
  const sudoersDir = join(root, 'sudoers.d');
  const agents = join(home, 'Library', 'LaunchAgents');
  const installDir = join(home, 'Application Support', 'vibeterm');
  for (const dir of [daemons, sudoersDir, agents, installDir])
    await mkdir(dir, { recursive: true });

  const gui = `gui/${process.getuid?.() ?? 0}`;
  const ruleFile = join(sudoersDir, 'vibeterm-launchd-vibeterm');
  const state = { sudo: options.sudo ?? 'cached' };
  const loaded = new Set<string>();
  const launchctl = createLaunchctl(loaded, gui, options.guiSession !== false);
  const builtin = createBuiltin(launchctl, options.failOn);
  const sudo = createSudo({ builtin, state, ruleFile, password: options.password });
  const { run, calls, inputs } = recordRuns(builtin, sudo);
  const logs: string[] = [];

  const deps: ServiceDeps = {
    manager: 'launchd',
    run,
    euid: options.euid ?? 501,
    isInteractive: () => false,
    resolveBin: (name) => `/bin/${name}`,
    launchDaemonsDir: daemons,
    sudoersDir,
    homeDir: home,
    username: 'alice',
    groupName: 'staff',
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
  };
  const install: ServiceInstallOptions = {
    serviceName: 'vibeterm',
    installDir,
    runScriptPath: join(installDir, 'run.sh'),
    autostart: true,
  };

  return {
    root,
    installDir,
    agentPlist: join(agents, 'com.vibeterm.vibeterm.plist'),
    daemonPlist: join(daemons, 'com.vibeterm.vibeterm.plist'),
    agents,
    daemons,
    ruleFile,
    gui,
    calls,
    inputs,
    logs,
    loaded,
    state,
    deps,
    system: { ...deps, launchdDomain: 'system' as const },
    install,
    /** 只看改动性的命令；暂存文件名归一 */
    mutations: () =>
      calls
        .filter((call) => !/launchctl print|^id /.test(call))
        .map((call) => call.replace(/\S*vibeterm-service-[^/\s]+\/staged/g, '<staged>')),
    /** 写一份指向本安装 run.sh 的外来 plist */
    foreignPlist: async (dir: string, label: string): Promise<string> => {
      const path = join(dir, `${label}.plist`);
      const script = `${installDir}/run.sh`;
      await writeFile(
        path,
        `<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${script}</string></array></dict></plist>`
      );
      return path;
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export type FakeLaunchd = Awaited<ReturnType<typeof fakeLaunchd>>;
