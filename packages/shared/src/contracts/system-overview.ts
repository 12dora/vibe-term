// `GET /api/system/overview` 契约（远端节点经 `/n/<id>/api/system/overview`）。
// 旧节点返回 404，消费方按「无指标、无窗口」展示。

export interface SystemOverviewWindow {
  id: string;
  index: number;
  /** 有自定义名时为自定义名，否则是 tmux 窗口名。 */
  name: string;
  active: boolean;
  paneCount: number;
  /** 以下三项取自活动窗格。 */
  activePaneId: string | null;
  command: string | null;
  path: string | null;
}

export interface SystemOverviewDevice {
  deviceId: string;
  /** null = 当前无法得知（SSH 设备未连接、tmux 不可达、超时）。 */
  windows: SystemOverviewWindow[] | null;
}

export interface SystemOverview {
  /** process.platform */
  os: string;
  arch: string;
  uptimeSec: number;
  /** usagePercent 为整机 0..100，测不出时为 null。 */
  cpu: { count: number; usagePercent: number | null };
  mem: { totalBytes: number; usedBytes: number };
  /** 用户主目录所在卷。 */
  disk: { totalBytes: number; usedBytes: number } | null;
  /** 全部已配置设备，按设备列表顺序。 */
  devices: SystemOverviewDevice[];
}
