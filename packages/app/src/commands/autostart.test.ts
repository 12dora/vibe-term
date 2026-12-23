import { afterEach, describe, expect, test } from 'bun:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertKnownFlags, parseArgs, resolveNestedCommand } from '../lib/args';
import { runCommand } from '../lib/process';
import { installService } from '../lib/service';
import {
  type FakeLaunchd,
  type FakeLaunchdOptions,
  fakeLaunchd,
} from '../lib/test-support/fake-launchd';
import type { InstallMeta } from '../types';
import { type AutostartDeps, runAutostart } from './autostart';
import { checkForeignLaunchdJobs } from './doctor-service';

const fakes: FakeLaunchd[] = [];

afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.cleanup();
});

const JOB = 'system/com.vibeterm.vibeterm';
const PASSWORD = 'correct horse';

/** 一个登录后启动、正在运行的安装 */
async function fixture(options: FakeLaunchdOptions = {}, extra: Partial<AutostartDeps> = {}) {
  const f = await fakeLaunchd(options);
  fakes.push(f);
  const metaPath = join(f.installDir, 'install-meta.json');
  const meta = { serviceName: 'vibeterm', installDir: f.installDir, autostart: true };
  await writeFile(metaPath, JSON.stringify({ ...meta, cliVersion: '2.28.0', linger: true }));
  await writeFile(join(f.installDir, 'app.env'), 'GATEWAY_PORT=19999\n');
  if (options.guiSession !== false) await installService(f.install, f.deps);
  f.calls.length = 0;
  f.inputs.length = 0;
  const output: string[] = [];
  const deps: AutostartDeps = {
    platform: 'darwin',
    service: f.deps,
    probes: { ownedAlive: () => false, portBusy: async () => false },
    healthCheck: async () => undefined,
    isTTY: true,
    log: (line) => output.push(line),
    ...extra,
  };
  const go = (...argv: string[]) => {
    const parsed = parseArgs(['autostart', ...argv, '--install-dir', f.installDir]);
    return runAutostart(argv[0] as 'boot' | 'login' | 'status', parsed, deps);
  };
  const readMeta = async () => JSON.parse(await readFile(metaPath, 'utf8')) as InstallMeta;
  return { f, go, output, readMeta };
}

const failure = (promise: Promise<void>): Promise<string> =>
  promise.then(
    () => '',
    (err) => String(err.message)
  );

describe('autostart boot', () => {
  test('moves the agent to the system domain and records it', async () => {
    const { f, go, readMeta } = await fixture();
    await go('boot');
    expect([...f.loaded]).toEqual([JOB]);
    expect(await readdir(f.agents)).toEqual([]);
    expect(await readFile(f.ruleFile, 'utf8')).toContain('alice ALL=(root) NOPASSWD:');
    expect(await readMeta()).toMatchObject({
      serviceManager: 'launchd',
      launchdDomain: 'system',
      launchdSudoers: true,
      autostart: true,
      cliVersion: '2.28.0',
      linger: true,
    });
  });

  test('a second run changes nothing', async () => {
    const { f, go, output } = await fixture();
    await go('boot');
    f.calls.length = 0;
    await go('boot');
    const probe = `sudo -n -k /bin/launchctl bootstrap system ${f.daemonPlist}`;
    expect(new Set(f.mutations())).toEqual(new Set([probe]));
    expect(output.at(-1)).toContain('Nothing to change');
  });

  test('refreshes an outdated daemon plist', async () => {
    const { f, go } = await fixture();
    await go('boot');
    const wanted = await readFile(f.daemonPlist, 'utf8');
    await writeFile(f.daemonPlist, `${wanted}<!-- older -->`);
    await go('boot');
    expect(await readFile(f.daemonPlist, 'utf8')).toBe(wanted);
    expect([...f.loaded]).toEqual([JOB]);
  });

  test('a failed health check restores the agent and says so', async () => {
    const { f, go, readMeta } = await fixture(
      {},
      {
        healthCheck: async () => {
          throw new Error('no answer');
        },
      }
    );
    const before = await readFile(f.agentPlist, 'utf8');
    const message = await failure(go('boot'));
    expect(message).toContain('no answer');
    expect(message).toContain('restored');
    expect([...f.loaded]).toEqual([`${f.gui}/com.vibeterm.vibeterm`]);
    expect(await readFile(f.agentPlist, 'utf8')).toBe(before);
    expect(await readdir(f.daemons)).toEqual([]);
    expect(await Bun.file(f.ruleFile).exists()).toBe(false);
    expect((await readMeta()).launchdDomain).toBeUndefined();
  });

  test('a visudo failure stops before the running service is touched', async () => {
    const { f, go } = await fixture({
      failOn: (argv) => (argv[0].endsWith('visudo') ? 'syntax error' : null),
    });
    expect(await failure(go('boot'))).toContain('syntax error');
    expect([...f.loaded]).toEqual([`${f.gui}/com.vibeterm.vibeterm`]);
    expect(await readdir(f.daemons)).toEqual([]);
  });

  test('without sudo and without a terminal it names the command to run', async () => {
    const { f, go } = await fixture({ sudo: 'password' });
    const message = await failure(go('boot'));
    expect(message).toContain('vibeterm autostart boot --install-dir');
    expect(message).toContain('--sudo-stdin');
    expect([...f.loaded]).toEqual([`${f.gui}/com.vibeterm.vibeterm`]);
  });

  test('refuses to run as root', async () => {
    const { f, go } = await fixture({ euid: 0 });
    expect(await failure(go('boot'))).toContain('without sudo');
    expect(await readdir(f.daemons)).toEqual([]);
  });
});

describe('--sudo-stdin', () => {
  const stdin = { isTTY: false, readStdinLine: async () => PASSWORD };

  test('the password goes to sudo -S -v once, never into argv or output', async () => {
    const { f, go, output } = await fixture({ sudo: 'password', password: PASSWORD }, stdin);
    await go('boot', '--sudo-stdin');
    expect(f.calls.filter((call) => call.startsWith('sudo -S'))).toEqual(['sudo -S -v']);
    expect(f.inputs.filter(Boolean)).toEqual([`${PASSWORD}\n`]);
    expect([...f.calls, ...f.logs, ...output].join('\n')).not.toContain(PASSWORD);
    expect(f.loaded.has(JOB)).toBe(true);
  });

  test('a rejected password fails without being repeated in the message', async () => {
    const { f, go } = await fixture({ sudo: 'password', password: 'other' }, stdin);
    const message = await failure(go('boot', '--sudo-stdin'));
    expect(message).toContain('did not accept');
    expect(message).not.toContain(PASSWORD);
    expect(f.loaded.has(JOB)).toBe(false);
  });

  test('runCommand hands the input to the child', async () => {
    const result = await runCommand('cat', [], { input: 'one line\n' });
    expect(result).toMatchObject({ code: 0, stdout: 'one line\n' });
  });
});

describe('foreign launchd jobs', () => {
  const LABEL = 'com.example.terminal';

  test('boot stops with label, file and removal commands', async () => {
    const { f, go } = await fixture();
    const path = await f.foreignPlist(f.daemons, LABEL);
    const message = await failure(go('boot'));
    expect(message).toContain(LABEL);
    expect(message).toContain(path);
    expect(message).toContain('sudo launchctl bootout system/');
    expect(message).toContain('.disabled');
    expect(f.mutations()).toEqual([]);
  });

  test('--replace stops the job and renames its plist', async () => {
    const { f, go } = await fixture();
    const path = await f.foreignPlist(f.daemons, LABEL);
    f.loaded.add(`system/${LABEL}`);
    await go('boot', '--replace', LABEL);
    expect([...f.loaded]).toEqual([JOB]);
    expect(f.mutations()).toContain(`sudo -n /bin/launchctl bootout system/${LABEL}`);
    expect(f.mutations()).toContain(`sudo -n /bin/mv -f ${path} ${path}.disabled`);
    expect((await readdir(f.daemons)).sort()).toEqual([
      `${LABEL}.plist.disabled`,
      'com.vibeterm.vibeterm.plist',
    ]);
  });

  test('--replace is undone when the switch fails', async () => {
    const { f, go } = await fixture(
      {},
      {
        healthCheck: async () => {
          throw new Error('no answer');
        },
      }
    );
    await f.foreignPlist(f.daemons, LABEL);
    f.loaded.add(`system/${LABEL}`);
    expect(await failure(go('boot', '--replace', LABEL))).toContain('restored');
    expect(f.loaded.has(`system/${LABEL}`)).toBe(true);
    expect(f.loaded.has(JOB)).toBe(false);
    expect(await readdir(f.daemons)).toEqual([`${LABEL}.plist`]);
  });

  test('a user agent is replaced without sudo', async () => {
    const { f, go } = await fixture();
    await f.foreignPlist(f.agents, LABEL);
    f.loaded.add(`${f.gui}/${LABEL}`);
    await go('boot', '--replace', LABEL);
    expect(await readdir(f.agents)).toEqual([`${LABEL}.plist.disabled`]);
    expect(f.calls.some((call) => call.startsWith('sudo') && call.includes(LABEL))).toBe(false);
  });

  test('--replace for another label does not help', async () => {
    const { f, go } = await fixture();
    await f.foreignPlist(f.daemons, LABEL);
    expect(await failure(go('boot', '--replace', 'com.example.other'))).toContain(LABEL);
  });

  test('doctor warns about it and about our own label left in the other domain', async () => {
    const { f, go } = await fixture();
    const input = { serviceName: 'vibeterm', installDir: f.installDir };
    expect(await checkForeignLaunchdJobs(input, f.deps, 'darwin')).toEqual([]);
    await f.foreignPlist(f.daemons, LABEL);
    const checks = await checkForeignLaunchdJobs(input, f.deps, 'darwin');
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ id: 'service-foreign', level: 'warn' });
    expect(checks[0]?.detail).toContain(LABEL);
    expect(await checkForeignLaunchdJobs(input, f.deps, 'linux')).toEqual([]);

    await go('boot', '--replace', LABEL);
    await f.foreignPlist(f.agents, 'com.vibeterm.vibeterm');
    const system = { ...input, launchdDomain: 'system' as const };
    const leftover = await checkForeignLaunchdJobs(system, f.deps, 'darwin');
    expect(leftover[0]?.detail).toContain(f.agentPlist);
  });
});

describe('autostart login / status', () => {
  test('login returns to the agent and removes the system files', async () => {
    const { f, go, readMeta } = await fixture();
    await go('boot');
    await go('login');
    expect([...f.loaded]).toEqual([`${f.gui}/com.vibeterm.vibeterm`]);
    expect(await readdir(f.daemons)).toEqual([]);
    expect(await Bun.file(f.ruleFile).exists()).toBe(false);
    const meta = await readMeta();
    expect(meta.launchdDomain).toBe('gui');
    expect(meta.launchdSudoers).toBeUndefined();
  });

  test('login needs a desktop session', async () => {
    const { f, go } = await fixture({ guiSession: false });
    await go('boot');
    expect(await failure(go('login'))).toContain('desktop session');
    expect([...f.loaded]).toEqual([JOB]);
  });

  test('status prints the mode and changes nothing', async () => {
    const { f, go, output } = await fixture();
    await go('status');
    expect(output.join('\n')).toContain('after login');
    expect(f.mutations()).toEqual([]);
    await go('boot');
    output.length = 0;
    await go('status');
    expect(output.join('\n')).toContain('at boot, without login');
    expect(output.join('\n')).toContain('without a password: yes');
  });

  test('Linux only explains', async () => {
    const lines: string[] = [];
    const deps = { platform: 'linux' as const, log: (line: string) => lines.push(line) };
    await runAutostart('boot', parseArgs(['autostart', 'boot']), deps);
    expect(lines.join('\n')).toContain('already starts at boot');
  });
});

describe('autostart arguments', () => {
  test('subcommands and flags are recognised', () => {
    const parsed = parseArgs(['autostart', 'boot', '--sudo-stdin', '--replace', 'a.b']);
    expect(resolveNestedCommand(parsed).name).toBe('autostart.boot');
    expect(parsed.flags).toEqual({ 'sudo-stdin': true, replace: 'a.b' });
    expect(() => assertKnownFlags(parsed)).not.toThrow();
    expect(() => assertKnownFlags(parseArgs(['init', '--boot', '--sudo-stdin']))).not.toThrow();
    expect(() => assertKnownFlags(parseArgs(['autostart', 'status', '--boot']))).toThrow();
    expect(resolveNestedCommand(parseArgs(['autostart'])).name).toBe('unknown');
  });
});
