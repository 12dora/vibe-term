// 中继的硬上限与口令下限：网关校验、管理端表单与 CLI 共用。
import { RELAY_CTL_MAX_NODES } from './codec';

/** 租户配额的硬上限；任一字段越界回 `400 RELAY_BAD_QUOTA`。 */
export const RELAY_QUOTA_LIMITS = {
  /** `relay.list` 一帧最多带这么多节点，超出的看不见也连不通。 */
  maxNodes: RELAY_CTL_MAX_NODES,
  maxStreams: 65_536,
  bandwidthBytesPerSec: 10 * 1024 * 1024 * 1024,
  /** 单文件上限的天花板；再大也没有实际意义，且要留住整数精度。 */
  maxFileBytes: 1024 * 1024 * 1024 * 1024,
} as const;

/** 中继级限额的硬上限；越界回 `400 RELAY_BAD_LIMITS`。 */
export const RELAY_LIMITS_BOUNDS = {
  maxTenants: 65_536,
  /** 总带宽沿用单租户带宽的天花板：再高也超过任何单机网卡。 */
  totalBandwidthBytesPerSec: RELAY_QUOTA_LIMITS.bandwidthBytesPerSec,
} as const;

export const RELAY_PASSWORD_MIN_LENGTH = 8;
