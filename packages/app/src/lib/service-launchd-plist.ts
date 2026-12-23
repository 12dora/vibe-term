// launchd 注册的纯函数部分：label、两个域各自的 plist 路径、plist 内容与 system 域的 sudoers 规则。
import { homedir } from 'node:os';
import { join } from 'node:path';
import { currentOsAccount } from '../../../shared/src/env/os-account';
import type { LaunchdDomain } from './platform';
import { SUDOERS_DIR, assertSafeName, sudoersFileName } from './service-privilege';
import type { ServiceDeps, ServiceInstallOptions } from './service-types';

const LABEL_PREFIX = 'com.vibeterm.';
/** 协议外的历史前缀，全网升级到 ≥ 2.0 之前必须继续识别 */
const LEGACY_LABEL_PREFIX = 'com.tmex.';

export const LAUNCH_DAEMONS_DIR = '/Library/LaunchDaemons';

export function launchdLabel(serviceName: string): string {
  return `${LABEL_PREFIX}${serviceName}`;
}

export function legacyLaunchdLabel(serviceName: string): string {
  return `${LEGACY_LABEL_PREFIX}${serviceName}`;
}

export function launchdDomainOf(deps?: ServiceDeps): LaunchdDomain {
  return deps?.launchdDomain ?? 'gui';
}

export function agentsPlistPath(label: string, homeDir = homedir()): string {
  return join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
}

export function daemonPlistPath(serviceName: string, deps?: ServiceDeps): string {
  assertSafeName(serviceName);
  return join(deps?.launchDaemonsDir ?? LAUNCH_DAEMONS_DIR, `${launchdLabel(serviceName)}.plist`);
}

export function daemonSudoersPath(serviceName: string, deps?: ServiceDeps): string {
  return join(deps?.sudoersDir ?? SUDOERS_DIR, sudoersFileName('vibeterm-launchd-', serviceName));
}

export function localPlistPath(label: string, installDir: string): string {
  return join(installDir, `${label}.plist`);
}

/** gui 域一个 label 可能落在的位置：LaunchAgents（自启）与安装目录（不自启）。 */
export function guiPlistPaths(label: string, installDir?: string, homeDir?: string): string[] {
  const paths = [agentsPlistPath(label, homeDir)];
  if (installDir) paths.push(localPlistPath(label, installDir));
  return paths;
}

export function legacyLaunchdPlistPaths(
  serviceName: string,
  installDir?: string,
  homeDir?: string
): string[] {
  return guiPlistPaths(legacyLaunchdLabel(serviceName), installDir, homeDir);
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** system 域的 job 不经登录会话，运行身份与会话变量都要写明。 */
export interface DaemonAccount {
  user: string;
  group?: string;
  homeDir: string;
  shell: string;
}

const DAEMON_PATH = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
].join(':');

const DEFAULT_SHELL = '/bin/zsh';

export function daemonAccount(group: string, deps?: ServiceDeps): DaemonAccount {
  const info = currentOsAccount();
  return {
    user: deps?.username ?? info.username,
    group: group || undefined,
    homeDir: deps?.homeDir ?? info.homedir,
    shell: info.shell ?? DEFAULT_SHELL,
  };
}

function stringEntries(entries: [string, string][], indent: string): string {
  return entries
    .map(
      ([key, value]) =>
        `${indent}<key>${key}</key>\n${indent}<string>${escapeXml(value)}</string>\n`
    )
    .join('');
}

function accountEntries(account: DaemonAccount | undefined): string {
  if (!account) return '';
  const entries: [string, string][] = [['UserName', account.user]];
  if (account.group) entries.push(['GroupName', account.group]);
  return stringEntries(entries, '  ');
}

function sessionEnvEntries(account: DaemonAccount | undefined): string {
  if (!account) return '';
  const entries: [string, string][] = [
    ['HOME', account.homeDir],
    ['USER', account.user],
    ['LOGNAME', account.user],
    ['SHELL', account.shell],
    ['PATH', DAEMON_PATH],
  ];
  return stringEntries(entries, '    ');
}

function buildLaunchdPlistFor(
  label: string,
  names: { logBase: string; envPrefix: string },
  { runScriptPath, installDir }: ServiceInstallOptions,
  account?: DaemonAccount
): string {
  const { logBase: logBaseName, envPrefix: logEnvPrefix } = names;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
${accountEntries(account)}  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${escapeXml(runScriptPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(installDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
${sessionEnvEntries(account)}    <key>${logEnvPrefix}_LOG_FILE</key>
    <string>${escapeXml(join(installDir, `${logBaseName}.log`))}</string>
    <key>${logEnvPrefix}_LOG_ERR_FILE</key>
    <string>${escapeXml(join(installDir, `${logBaseName}.err.log`))}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(installDir, `${logBaseName}.log`))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(installDir, `${logBaseName}.err.log`))}</string>
</dict>
</plist>
`;
}

const CURRENT_NAMES = { logBase: 'vibeterm', envPrefix: 'VIBETERM' };
const LEGACY_NAMES = { logBase: 'tmex', envPrefix: 'TMEX' };

export function buildLaunchdPlist(options: ServiceInstallOptions): string {
  return buildLaunchdPlistFor(launchdLabel(options.serviceName), CURRENT_NAMES, options);
}

/** 迁移回滚专用：写回改名前那份 plist（旧 label / 旧日志名 / 旧环境变量名）。 */
export function buildLegacyLaunchdPlist(options: ServiceInstallOptions): string {
  return buildLaunchdPlistFor(legacyLaunchdLabel(options.serviceName), LEGACY_NAMES, options);
}

export function buildLaunchDaemonPlist(
  options: ServiceInstallOptions,
  account: DaemonAccount
): string {
  return buildLaunchdPlistFor(launchdLabel(options.serviceName), CURRENT_NAMES, options, account);
}

/** 只放行升级与重启要用的三条命令，参数写死、不带通配符。 */
export function buildLaunchdSudoers(input: {
  user: string;
  serviceName: string;
  launchctl: string;
  plistPath: string;
}): string {
  const { user, serviceName, launchctl, plistPath } = input;
  assertSafeName(user);
  assertSafeName(serviceName);
  const target = `system/${launchdLabel(serviceName)}`;
  const commands = [
    `${launchctl} bootout ${target}`,
    `${launchctl} bootstrap system ${plistPath}`,
    `${launchctl} kickstart -k ${target}`,
  ];
  return `# Written by VibeTerm: lets ${user} control the ${serviceName} launchd service.
${user} ALL=(root) NOPASSWD: ${commands.join(', ')}
`;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function plistLabel(xml: string): string | null {
  const match = /<key>\s*Label\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
  return match ? unescapeXml(match[1]).trim() : null;
}

/** plist 的任一字符串里是否出现这个 run.sh；`sh -c` 写法里的空格转义与 `~` / `$HOME` 一并认。 */
export function plistRunsScript(xml: string, runScriptPath: string, homeDir = homedir()): boolean {
  for (const [, raw] of xml.matchAll(/<string>([^<]*)<\/string>/g)) {
    const value = unescapeXml(raw)
      .replaceAll('\\ ', ' ')
      .replaceAll('${HOME}', homeDir)
      .replaceAll('$HOME', homeDir)
      .replaceAll('~/', `${homeDir}/`);
    if (value.includes(runScriptPath)) return true;
  }
  return false;
}
