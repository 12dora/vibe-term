// 窗口内存限额（systemd pane scope）设置与 CLI/HTTP 读取契约；网关与前端、CLI 共用。

export interface WindowMemorySettings {
  enabled: boolean;
  /** MemoryHigh，MiB。0 = 写成 infinity（清掉之前套过的上限），不是「别动这个属性」。 */
  memoryHighMb: number;
  /** MemoryMax，MiB。0 = 写成 infinity（清掉之前套过的上限），不是「别动这个属性」。 */
  memoryMaxMb: number;
  /** MemorySwapMax，MiB。0 = 写成 infinity（清掉之前套过的上限），不是「别动这个属性」。 */
  memorySwapMaxMb: number;
  /** 采样周期（秒）。 */
  sampleIntervalSec: number;
}

export const WINDOW_MEMORY_SETTINGS_KEYS = [
  'enabled',
  'memoryHighMb',
  'memoryMaxMb',
  'memorySwapMaxMb',
  'sampleIntervalSec',
] as const satisfies readonly (keyof WindowMemorySettings)[];

export const WINDOW_MEMORY_SETTINGS_DEFAULTS: WindowMemorySettings = {
  enabled: true,
  memoryHighMb: 8192,
  memoryMaxMb: 12288,
  memorySwapMaxMb: 4096,
  sampleIntervalSec: 5,
};

export const WINDOW_MEMORY_MB_MAX = 1_048_576;
export const WINDOW_MEMORY_INTERVAL_MIN_SEC = 2;
export const WINDOW_MEMORY_INTERVAL_MAX_SEC = 60;

export function windowMemorySettingsEqual(
  a: WindowMemorySettings,
  b: WindowMemorySettings
): boolean {
  return (
    a.enabled === b.enabled &&
    a.memoryHighMb === b.memoryHighMb &&
    a.memoryMaxMb === b.memoryMaxMb &&
    a.memorySwapMaxMb === b.memorySwapMaxMb &&
    a.sampleIntervalSec === b.sampleIntervalSec
  );
}

/**
 * 读数来源。`cgroup` = pane 的 `tmux-spawn-*.scope`（tmux ≥ 3.6 + systemd + cgroup v2），限额可用；
 * `rss` = 宿主没有 pane scope，退回按 pane 进程树 RSS 合计，限额**不可用**（不是「未设限」）。
 */
export type WindowMemorySource = 'cgroup' | 'rss';

export interface WindowMemorySample {
  windowId: string;
  current: number;
  /** 可回收缓存字节数，旧节点缺省。 */
  cache?: number;
  high: number;
  max: number;
  swapMax: number;
  oomKills: number;
  oomFlag: boolean;
  panes: number;
  sampledAt: number;
  source: WindowMemorySource;
}

export function windowMemoryInUse(sample: { current: number; cache?: number }): number {
  return Math.max(0, sample.current - (sample.cache ?? 0));
}

export interface SessionsMemoryWindow extends WindowMemorySample {
  windowName: string;
  scopes: string[];
  /**
   * 这份读数不能当现状：采样年龄超过 max(6 个采样周期, 60s)。
   * 为 true 时 high/max/swapMax 仍是上次采到的原值，调用方应改显示为未知。缺省视为新鲜。
   * 设备未连接时不返回窗口，而不是把上次的限额再交出去。
   */
  stale?: boolean;
  /**
   * 网关用自己的时钟算的采样年龄（毫秒），`now - sampledAt`。客户端用它判断过期，避免和节点时钟对不上。
   * 未采样（sampledAt 为 0）时不带。
   */
  sampledAgeMs?: number;
}

export interface SessionsMemoryDevice {
  deviceId: string;
  deviceName: string;
  connected: boolean;
  /** 能否量到内存（量不到就不发帧、不渲染徽标）。 */
  supported: boolean;
  /** 宿主能否按窗口限额；`false` 时限额设置写得进去但不会生效。null = 尚未判定。 */
  limitsSupported: boolean | null;
  windows: SessionsMemoryWindow[];
}

export interface SessionsMemoryResponse {
  devices: SessionsMemoryDevice[];
}
