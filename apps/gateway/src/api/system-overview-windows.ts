import type {
  Device,
  StateSnapshotPayload,
  SystemOverviewWindow,
  TmuxWindow,
} from '@vibeterm/shared';
import { readCustomNames } from '../settings/broadcaster';
import { isParkingWindowName } from '../tmux-client/external/constants';
import {
  isTmuxServerGoneMessage,
  isTmuxSocketMissingMessage,
} from '../tmux-client/external/helpers';
import {
  buildSnapshotQueryArgv,
  parseCombinedSnapshotOutput,
} from '../tmux-client/external/snapshot-batch';
import {
  parseSnapshotPanes,
  parseSnapshotSession,
  parseSnapshotWindows,
} from '../tmux-client/external/snapshot-projector';
import type { CommandResult } from '../tmux-client/external/types';
import { buildLocalTmuxArgv } from '../tmux-client/local-external-connection';
import { buildLocalTmuxEnv, getLocalShellPath } from '../tmux/local-shell-path';
import { getDeviceSnapshot } from '../tmux/snapshot-directory';
import { runBounded } from './system-overview-exec';

export type OverviewWindowDevice = Pick<Device, 'id' | 'type' | 'session'>;

export interface OverviewWindowSources {
  getSnapshot: (deviceId: string) => StateSnapshotPayload | null;
  /** 在本机 tmux 上执行一次；超时或起不来返回 null。 */
  runTmux: (argv: string[]) => Promise<CommandResult | null>;
  customNames: typeof readCustomNames;
}

const liveSources: OverviewWindowSources = {
  getSnapshot: getDeviceSnapshot,
  customNames: readCustomNames,
  runTmux: (argv) =>
    runBounded(buildLocalTmuxArgv(argv), { env: buildLocalTmuxEnv(getLocalShellPath()) }),
};

/**
 * 已连接设备取现成快照；未连接的本机设备只读查询一次 tmux（不建会话、不 attach）。
 * SSH 设备没有快照就是未知，这里绝不为它建连接。
 */
export async function collectDeviceWindows(
  device: OverviewWindowDevice,
  sources: OverviewWindowSources = liveSources
): Promise<SystemOverviewWindow[] | null> {
  const session = sources.getSnapshot(device.id)?.session;
  let windows: readonly TmuxWindow[] | null = session?.windows ?? null;
  if (!windows && device.type === 'local') {
    windows = await queryLocalWindows(device, sources.runTmux);
  }
  // 快照里的 customName 会被下一次全量快照冲掉，两个来源都以网关的自定义名表为准。
  return windows && toOverviewWindows(windows, sources.customNames(device.id)?.windows ?? {});
}

async function queryLocalWindows(
  device: OverviewWindowDevice,
  runTmux: OverviewWindowSources['runTmux']
): Promise<TmuxWindow[] | null> {
  const sessionName = device.session?.trim() || 'vibeterm';
  const query = buildSnapshotQueryArgv(sessionName);
  const result = await runTmux(query.combined);
  if (!result) return null;
  if (result.exitCode !== 0) return isSessionAbsent(result.stderr) ? [] : null;
  const sections = parseCombinedSnapshotOutput(result.stdout);
  if (!sections) return null;
  const context = { logPrefix: '[overview]', deviceId: device.id };
  // tmux 按前缀匹配会话名：配置的会话不存在时可能答的是另一个会话。
  if (parseSnapshotSession(sections.session.split('\n'), context)?.name !== sessionName) return [];
  const { windows } = parseSnapshotWindows(sections.windows.split('\n'), context);
  parseSnapshotPanes(sections.panes.split('\n'), windows, context);
  return [...windows.values()];
}

// 没有 server 时套接字文件通常不存在，与会话不存在同样按空列表处理。
function isSessionAbsent(stderr: string): boolean {
  return isTmuxServerGoneMessage(stderr) || isTmuxSocketMissingMessage(stderr);
}

function toOverviewWindows(
  windows: readonly TmuxWindow[],
  customNames: Record<string, string>
): SystemOverviewWindow[] {
  return windows
    .filter((window) => !isParkingWindowName(window.name))
    .sort((left, right) => left.index - right.index)
    .map((window) => toOverviewWindow(window, customNames[window.id]));
}

function toOverviewWindow(window: TmuxWindow, customName?: string): SystemOverviewWindow {
  const pane = window.panes.find((candidate) => candidate.active);
  return {
    id: window.id,
    index: window.index,
    name: window.name,
    customName: customName?.trim() || null,
    active: window.active,
    paneCount: window.panes.length,
    activePaneId: pane?.id ?? null,
    title: pane?.title?.trim() || null,
    command: pane?.currentCommand ?? null,
    path: pane?.currentPath ?? null,
  };
}
