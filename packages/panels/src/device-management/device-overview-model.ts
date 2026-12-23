// 设备概览卡片的展示口径：窗口行、路径缩写、系统名、占用百分比与运行时长。纯函数，不碰 store。

import type { SystemOverviewWindow, TmuxWindow } from '@vibeterm/shared';
import { buildWindowTitleParts } from '@vibeterm/stores';
import type { DeviceConnectionStatus } from '../device-connection';
import { pickActivePane } from '../device-tree/device-tree-navigation';

/** 到这个百分比就变成警示色 */
export const METER_WARN_PERCENT = 85;

export interface DeviceWindowRow {
  id: string;
  /** 与侧栏一致：自定义名、窗格标题、窗口名依次取 */
  name: string;
  /** 标签上用的短名：shell 的 `用户@主机: 路径` 标题只留路径 */
  label: string;
  /** 活动窗格的 `进程 路径`；进程名与窗口名相同时只留路径 */
  detail: string;
  paneId: string | null;
  active: boolean;
}

const HOME_DIR = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/;
const PATH_TAIL_SEGMENTS = 2;

/** 家目录写成 `~`；层级多时中间折成 `…`，留住最能认出目录的末两段。 */
export function shortenPath(path: string): string {
  const compact = path.replace(HOME_DIR, '~');
  const segments = compact.split('/');
  if (segments.length <= PATH_TAIL_SEGMENTS + 2) return compact;
  return [segments[0], '…', ...segments.slice(-PATH_TAIL_SEGMENTS)].join('/');
}

const SHELL_TITLE = /^[\w.-]+@[\w.-]+:\s*(\S.*)$/;

type TitledWindow = Parameters<typeof buildWindowTitleParts>[0] & { id: string; active: boolean };

function windowRow(
  window: TitledWindow,
  pane: { id: string | null; command?: string | null; path?: string | null }
): DeviceWindowRow {
  const name = buildWindowTitleParts(window).title;
  const command = pane.command && pane.command !== name ? pane.command : null;
  const path = pane.path ? shortenPath(pane.path) : null;
  const shellPath = SHELL_TITLE.exec(name)?.[1];
  return {
    id: window.id,
    name,
    label: shellPath ? shortenPath(shellPath) : name,
    detail: [command, path].filter(Boolean).join(' '),
    paneId: pane.id,
    active: window.active,
  };
}

export function liveWindowRows(windows: readonly TmuxWindow[]): DeviceWindowRow[] {
  return windows.map((window) => {
    const pane = pickActivePane(window.panes);
    return windowRow(window, {
      id: pane?.id ?? null,
      command: pane?.currentCommand,
      path: pane?.currentPath,
    });
  });
}

export function overviewWindowRows(windows: readonly SystemOverviewWindow[]): DeviceWindowRow[] {
  return windows.map((window) =>
    windowRow(
      { ...window, panes: [{ active: true, title: window.title }] },
      { id: window.activePaneId, command: window.command, path: window.path }
    )
  );
}

/**
 * 本页连着这台设备就用实时快照，否则用概览接口的回答；两者都没有为 null。
 * 断开后 store 里仍留着旧快照，因此必须以连接态为准。
 */
export function resolveWindowRows(
  status: DeviceConnectionStatus,
  live: readonly TmuxWindow[] | null,
  overview: readonly SystemOverviewWindow[] | null
): DeviceWindowRow[] | null {
  if (status === 'connected' && live) return liveWindowRows(live);
  return overview ? overviewWindowRows(overview) : null;
}

const MAX_CHIPS = 3;
/** 一行标签的容量，按拉丁字符宽度计；最窄的卡片（248 px）除去「+N」后约能放下这么多。 */
const CHIP_ROW_UNITS = 33;
/** 标签的内边距与间隔折合的字符宽度 */
const CHIP_PADDING_UNITS = 4;
/** 单个名字最多按这个宽度计，更长的在标签里截断 */
const CHIP_NAME_UNITS = 14;

function nameUnits(name: string): number {
  let units = 0;
  for (const char of name) units += (char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return units;
}

/** 按名字长短决定一行摆几个标签（1 到 3 个），避免每个都截得只剩一两个字；其余收进「+N」。 */
export function chipCount(names: readonly string[]): number {
  let used = 0;
  let count = 0;
  for (const name of names.slice(0, MAX_CHIPS)) {
    used += Math.min(nameUnits(name), CHIP_NAME_UNITS) + CHIP_PADDING_UNITS;
    if (count > 0 && used > CHIP_ROW_UNITS) break;
    count += 1;
  }
  return count;
}

/** 标签的取舍：当前窗口在最前，其余按 tmux 顺序。 */
export function chipWindows(rows: readonly DeviceWindowRow[]): DeviceWindowRow[] {
  const ordered = [...rows.filter((row) => row.active), ...rows.filter((row) => !row.active)];
  return ordered.slice(0, chipCount(ordered.map((row) => row.label)));
}

const OS_LABELS: Record<string, string> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

export function osLabel(platform: string): string {
  return OS_LABELS[platform] ?? platform;
}

export function usagePercent(usage: { totalBytes: number; usedBytes: number }): number | null {
  if (!(usage.totalBytes > 0)) return null;
  return clampPercent((usage.usedBytes / usage.totalBytes) * 100);
}

export function clampPercent(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(Math.min(100, Math.max(0, value)));
}

/** 运行时长只取最大的一档，最小一分钟。 */
export function uptimeDuration(uptimeSec: number): { key: string; value: number } {
  const minutes = Math.max(1, Math.floor(uptimeSec / 60));
  if (minutes < 60) return { key: 'nodes.badge.durationMinutes', value: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: 'nodes.badge.durationHours', value: hours };
  return { key: 'nodes.badge.durationDays', value: Math.floor(hours / 24) };
}
