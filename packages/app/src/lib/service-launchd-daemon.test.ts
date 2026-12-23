import { afterEach, describe, expect, test } from 'bun:test';
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstallMeta } from '../types';
import {
  getServiceStatus,
  installLegacyLabelledService,
  installService,
  restartService,
  serviceHint,
  startService,
  stopService,
  uninstallService,
} from './service';
import { launchdControlReady } from './service-launchd';
import {
  checkDaemonSudoers,
  detectLaunchdDomain,
  plannedDaemonPlist,
  writeDaemonFiles,
} from './service-launchd-daemon';
import { buildLaunchdSudoers, plistRunsScript } from './service-launchd-plist';
import { PrivilegeError } from './service-privilege';
import {
  type FakeLaunchd,
  type FakeLaunchdOptions,
  fakeLaunchd,
} from './test-support/fake-launchd';
import { withLaunchdDomain } from './upgrade-repair-meta';
import { createManagedServiceControl } from './upgrade-service-control';

const fakes: FakeLaunchd[] = [];

afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.cleanup();
});

async function fixture(options?: FakeLaunchdOptions): Promise<FakeLaunchd> {
  const fake = await fakeLaunchd(options);
  fakes.push(fake);
  return fake;
}

/** 已登记并在运行的 system 域安装，之后只剩免密规则可用 */
async function registered(): Promise<FakeLaunchd> {
  const f = await fixture();
  await writeDaemonFiles('vibeterm', await plannedDaemonPlist(f.install, f.deps), f.deps);
  await startService('vibeterm', f.installDir, f.system);
  f.state.sudo = 'rule';
  f.calls.length = 0;
  return f;
}

const JOB = 'system/com.vibeterm.vibeterm';

describe('daemon files', () => {
  test('the plist runs as the installing user with a session-like environment', async () => {
    const f = await fixture();
    const plist = await plannedDaemonPlist(f.install, f.deps);
    expect(plist).toContain('<key>UserName</key>\n  <string>alice</string>');
    expect(plist).toContain('<key>GroupName</key>\n  <string>staff</string>');
    expect(plist).toContain(`<key>HOME</key>\n    <string>${f.deps.homeDir}</string>`);
    for (const key of ['USER', 'LOGNAME', 'SHELL', 'PATH']) {
      expect(plist).toContain(`<key>${key}</key>`);
    }
    for (const key of ['RunAtLoad', 'KeepAlive', 'AbandonProcessGroup']) {
      expect(plist).toContain(`<key>${key}</key>\n  <true/>`);
    }
  });

  test('sudoers lists exact commands for one user, without wildcards', () => {
    const rule = buildLaunchdSudoers({
      user: 'alice',
      serviceName: 'vibeterm',
      launchctl: '/bin/launchctl',
      plistPath: '/Library/LaunchDaemons/com.vibeterm.vibeterm.plist',
    });
    expect(rule.trim().split('\n').at(-1)).toBe(
      `alice ALL=(root) NOPASSWD: /bin/launchctl bootout ${JOB}, /bin/launchctl bootstrap system /Library/LaunchDaemons/com.vibeterm.vibeterm.plist, /bin/launchctl kickstart -k ${JOB}`
    );
    expect(rule).not.toContain('*');
    const input = { serviceName: 'vibeterm', launchctl: '/bin/launchctl', plistPath: '/x' };
    expect(() => buildLaunchdSudoers({ ...input, user: 'a b' })).toThrow();
    expect(() => buildLaunchdSudoers({ ...input, user: 'alice', serviceName: '*' })).toThrow();
  });

  test('writing: rule checked first, both files owned by root:wheel', async () => {
    const f = await fixture();
    await writeDaemonFiles('vibeterm', '<plist/>', f.deps);
    expect(f.mutations()).toEqual([
      'sudo -n /bin/visudo -cf <staged>',
      `sudo -n /bin/install -m 0440 -o root -g wheel <staged> ${f.ruleFile}`,
      `sudo -n /bin/install -m 0644 -o root -g wheel <staged> ${f.daemonPlist}`,
    ]);
  });

  test('a visudo failure leaves nothing behind', async () => {
    const f = await fixture({
      failOn: (argv) => (argv[0].endsWith('visudo') ? 'syntax error' : null),
    });
    await expect(checkDaemonSudoers('vibeterm', f.deps)).rejects.toThrow('syntax error');
    await expect(writeDaemonFiles('vibeterm', '<plist/>', f.deps)).rejects.toThrow('syntax error');
    expect(await readdir(f.daemons)).toEqual([]);
    expect(await readdir(f.system.sudoersDir ?? '')).toEqual([]);
  });

  test('plistRunsScript accepts shell-escaped and home-relative paths', () => {
    const script = '/Users/alice/Library/Application Support/vibeterm/run.sh';
    const wrap = (value: string) => `<array><string>${value}</string></array>`;
    const home = '/Users/alice';
    expect(plistRunsScript(wrap(script), script, home)).toBe(true);
    const escaped = 'exec ~/Library/Application\\ Support/vibeterm/run.sh';
    expect(plistRunsScript(wrap(escaped), script, home)).toBe(true);
    expect(plistRunsScript(wrap('/opt/other/run.sh'), script, home)).toBe(false);
  });

  test('the domain can be recovered from disk', async () => {
    const f = await registered();
    expect(await detectLaunchdDomain(f.install, f.deps)).toBe('system');
    const other = { serviceName: 'vibeterm', installDir: '/opt/other' };
    expect(await detectLaunchdDomain(other, f.deps)).toBe('gui');

    const meta: InstallMeta = {
      ...f.install,
      platform: 'darwin',
      updatedAt: '',
      cliVersion: '2.28.0',
      serviceMode: 'managed',
    };
    expect((await withLaunchdDomain(meta, f.installDir, f.deps)).launchdDomain).toBe('system');
    const linux = await withLaunchdDomain({ ...meta, platform: 'linux' }, f.installDir, f.deps);
    expect(linux.launchdDomain).toBeUndefined();
  });
});

describe('control of a system-domain service', () => {
  test('stop, start and restart only use commands the rule allows', async () => {
    const f = await registered();
    await stopService('vibeterm', f.installDir, { legacyServiceName: 'tmex', deps: f.system });
    await startService('vibeterm', f.installDir, f.system);
    await restartService('vibeterm', f.installDir, f.system);
    expect(f.mutations()).toEqual([
      `sudo -n /bin/launchctl bootout ${JOB}`,
      `sudo -n /bin/launchctl bootstrap system ${f.daemonPlist}`,
      `sudo -n /bin/launchctl kickstart -k ${JOB}`,
    ]);
  });

  test('status needs no root and reads the system domain', async () => {
    const f = await registered();
    const status = await getServiceStatus('vibeterm', f.installDir, { deps: f.system });
    expect(status).toMatchObject({ installed: true, running: true, autostartEnabled: true });
    expect(f.calls).toEqual([`launchctl print ${JOB}`]);
    expect(await serviceHint('vibeterm', f.system)).toBe(`launchctl print ${JOB}`);
  });

  test('without the rule and without a terminal a stop fails instead of being ignored', async () => {
    const f = await registered();
    f.state.sudo = 'password';
    await writeFile(f.ruleFile, '');
    const error = await stopService('vibeterm', f.installDir, { deps: f.system }).catch((e) => e);
    expect(error).toBeInstanceOf(PrivilegeError);
  });

  test('upgrade stop / start: no LaunchAgent, no rewrite of the plist', async () => {
    const f = await registered();
    const control = createManagedServiceControl({
      serviceName: 'vibeterm',
      installDir: f.installDir,
      autostart: true,
      runScriptPath: f.install.runScriptPath,
      deps: f.system,
      probes: { ownedAlive: () => false, portBusy: async () => false },
    });
    await control.stop();
    expect(await control.isRunning()).toBe(false);
    await control.start();
    expect(await control.isRunning()).toBe(true);
    expect(f.mutations()).toEqual([
      `sudo -n /bin/launchctl bootout ${JOB}`,
      `sudo -n /bin/launchctl bootstrap system ${f.daemonPlist}`,
    ]);
    expect(await readdir(f.agents)).toEqual([]);
    expect(f.logs).toEqual([]);
  });

  test('a rollback with the old label also stays in the system domain', async () => {
    const f = await registered();
    await installLegacyLabelledService(f.install, f.system);
    expect(f.loaded.has(JOB)).toBe(true);
    expect(await readdir(f.agents)).toEqual([]);
  });

  test('an outdated plist is used as is, with one line in the log', async () => {
    const f = await registered();
    await appendFile(f.daemonPlist, '<!-- older -->\n');
    const before = await readFile(f.daemonPlist, 'utf8');
    await installService(f.install, f.system);
    expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toContain('vibeterm autostart boot');
    expect(await readFile(f.daemonPlist, 'utf8')).toBe(before);
  });

  test('a missing or foreign plist is an error, never replaced', async () => {
    const f = await fixture();
    await expect(installService(f.install, f.system)).rejects.toThrow('vibeterm autostart boot');
    await writeFile(f.daemonPlist, '<plist><string>/opt/other/run.sh</string></plist>');
    await expect(installService(f.install, f.system)).rejects.toThrow(f.daemonPlist);
    expect(f.mutations()).toEqual([]);
    expect(await readdir(f.agents)).toEqual([]);
  });

  test('uninstall removes the job, the rule and the plist', async () => {
    const f = await registered();
    f.state.sudo = 'cached';
    await uninstallService({ serviceName: 'vibeterm', installDir: f.installDir }, f.system);
    expect(f.mutations()).toEqual([
      expect.stringMatching(/^sudo -n \S*\/true$/),
      `sudo -n /bin/launchctl bootout ${JOB}`,
      `sudo -n /bin/rm -f ${f.ruleFile}`,
      `sudo -n /bin/rm -f ${f.daemonPlist}`,
    ]);
  });

  test('uninstall without sudo names the manual commands', async () => {
    const f = await registered();
    const error = await uninstallService(
      { serviceName: 'vibeterm', installDir: f.installDir },
      f.system
    ).catch((e) => e);
    expect(String(error.message)).toContain(`sudo launchctl bootout ${JOB}`);
    expect(String(error.message)).toContain(join(f.daemons, 'com.vibeterm.vibeterm.plist'));
    // 没拿到授权就不停服务
    expect(f.loaded.has(JOB)).toBe(true);
  });
});

describe('launchdControlReady', () => {
  test('ready through the rule only; cached credentials do not count', async () => {
    const f = await registered();
    expect(await launchdControlReady('vibeterm', f.deps)).toBe(true);
    expect(f.mutations()).toEqual([`sudo -n -k /bin/launchctl bootstrap system ${f.daemonPlist}`]);
    await writeFile(f.ruleFile, '');
    f.state.sudo = 'cached';
    expect(await launchdControlReady('vibeterm', f.deps)).toBe(false);
  });

  test('does not probe while the job is not loaded', async () => {
    const f = await registered();
    f.loaded.clear();
    expect(await launchdControlReady('vibeterm', f.deps)).toBe(false);
    expect(f.mutations()).toEqual([]);
  });
});
