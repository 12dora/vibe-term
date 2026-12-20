// Mesh 节点行契约：`GET /api/mesh/nodes` 单行、NODE_EVENT 字段、CLI 列共用这一份。
// 直连失败码是对外契约（`nodes.badge.failure.<code>`），改动必须连带改三语文案。

import type { MeshPortReachCode, PortPurpose, PortRange } from '../net/port-plan';
import type { MeshNodeOperation } from './system';

/** entry 到节点的到达路径分类；`null` 表示尚无实测路径。 */
export const MESH_NODE_REACH_KINDS = ['lan', 'wan', 'relay'] as const;
export type MeshNodeReach = (typeof MESH_NODE_REACH_KINDS)[number] | null;

/** 线上/旧数据里的任意值收敛成 `MeshNodeReach`，未知值一律 `null`。 */
export function normalizeMeshNodeReach(value: unknown): MeshNodeReach {
  return (MESH_NODE_REACH_KINDS as readonly unknown[]).includes(value)
    ? (value as MeshNodeReach)
    : null;
}
/** entry ↔ node 的直连承载（不含中继）。 */
export const MESH_DIRECT_LINK_TRANSPORTS = ['dc', 'ws-secure'] as const;
export type MeshDirectLinkTransport = (typeof MESH_DIRECT_LINK_TRANSPORTS)[number];

/** entry ↔ node 的全部承载类型；`null` 表示未知。 */
export const MESH_NODE_TRANSPORTS = [...MESH_DIRECT_LINK_TRANSPORTS, 'relay'] as const;
export type MeshNodeTransportKind = (typeof MESH_NODE_TRANSPORTS)[number];
export type MeshNodeTransport = MeshNodeTransportKind | null;

export function isMeshDirectLinkTransport(value: unknown): value is MeshDirectLinkTransport {
  return (MESH_DIRECT_LINK_TRANSPORTS as readonly unknown[]).includes(value);
}

/** 线上/旧数据里的任意值收敛成 `MeshNodeTransport`，未知值一律 `null`。 */
export function normalizeMeshNodeTransport(value: unknown): MeshNodeTransport {
  return (MESH_NODE_TRANSPORTS as readonly unknown[]).includes(value)
    ? (value as MeshNodeTransportKind)
    : null;
}

/** WebRTC ICE 候选类型（与 W3C `RTCIceCandidateType` 对齐）。 */
export const ICE_CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay'] as const;
export type IceCandidateType = (typeof ICE_CANDIDATE_TYPES)[number];

export function isIceCandidateType(value: unknown): value is IceCandidateType {
  return (ICE_CANDIDATE_TYPES as readonly unknown[]).includes(value);
}

export const DIRECT_FAILURE_CODES = [
  'timeout',
  'refused',
  'unreachable',
  'reset',
  'tls',
  'handshake',
  'revoked',
  'untrusted',
  'backoff',
  'no_endpoints',
  'ice_failed',
  'no_candidates',
  'dc_open_timeout',
  'dc_closed',
  'liveness_timeout',
  'signal_dropped',
  'signaling_state',
  'rtc_unavailable',
  'not_direct_capable',
  'breaker_cooling',
  /** 熔断生效但没有解除时刻（永久禁拨）：`breaker_cooling` 的模板要 `{{until}}`，不能复用。 */
  'breaker_paused',
  'aborted',
  'no_srflx',
  'stun_unconfigured',
  'other',
] as const;

export type DirectFailureCode = (typeof DIRECT_FAILURE_CODES)[number];

/** `wsCode` 的插值参数：`backoff` 带 `seconds`，其余带发起过的 `url`。 */
export interface DirectFailureWsParams {
  url?: string;
  seconds?: number;
}

/** `dcCode` 的插值参数：`breaker_cooling` 带熔断解除时刻（epoch 毫秒）。 */
export interface DirectFailureDcParams {
  until?: number;
}

/** 最近一次直连尝试的失败原因（按承载分开记）；从未尝试为 `null`。 */
export interface MeshNodeDirectFailure {
  /** 记录时刻（epoch 毫秒）。 */
  at: number;
  /** ws 直连的失败原因原文，形如 `timeout ws://10.77.88.3:39001/peer`。 */
  ws?: string | null;
  /** ws 失败的分类码；旧网关不下发。 */
  wsCode?: DirectFailureCode | null;
  wsParams?: DirectFailureWsParams | null;
  /** DataChannel 直连的失败原因原文，形如 `datachannel open timeout`。 */
  dc?: string | null;
  /** DataChannel 失败的分类码；旧网关不下发。 */
  dcCode?: DirectFailureCode | null;
  dcParams?: DirectFailureDcParams | null;
}

/** DataChannel 拨号熔断器快照；未尝试或旧后端不下发。 */
export interface MeshNodeDcBreaker {
  cooling: boolean;
  until: number | null;
  failures: number;
  level: number;
  lastFailureKind: string | null;
}

/** node↔node DataChannel 快路径（peer-rt 冗余副本）计数；仅两端协商成功的 dc 链路下发。 */
export interface MeshNodeDcFastPath {
  /** 1 = peer-rt 已打开可用。 */
  fastActive: number;
  copiesSent: number;
  /** 快副本先于可靠副本交付的条数。 */
  deliveredEarly: number;
  /** 已由快副本交付、随后到达被丢弃的可靠副本条数。 */
  droppedDup: number;
  /** 可靠副本先到、随后被丢弃的快副本条数。 */
  fastLate: number;
  bufferOverflows: number;
  desync: number;
}

/** 一条打开的对端路径：`rttMs` 为近 60 s ping 中位数，样本不足为 null；`live` 表示新出站流走它。 */
export type MeshNodePath = {
  transport: Exclude<MeshNodeTransport, null>;
  rttMs: number | null;
  live: boolean;
};

export type MeshPortReach = {
  purpose: PortPurpose;
  proto: 'tcp' | 'udp';
  port?: number;
  range?: PortRange;
  status: 'open' | 'blocked' | 'unknown';
  code?: MeshPortReachCode;
  checkedAt?: number;
};

/** `GET /api/mesh/nodes` 的单行（**需会话**）。 */
export interface MeshNode {
  id: string;
  name: string;
  /** base64url，32 字节 */
  publicKey: string;
  online: boolean;
  /**
   * entry ↔ node 的到达路径：`lan`（对端地址为私网/本机）、`wan`（公网直连）、
   * `relay`（relayed / forwarded）、null（不可达）。
   */
  reach: MeshNodeReach;
  /** 实际 peer link 承载。 */
  transport?: MeshNodeTransport;
  /** entry ↔ node 当前 live 路径的评分：近 60 s ping/pong 往返的中位数（毫秒）；未测得为 null。 */
  rttMs?: number | null;
  /** `transport==='relay'` 时实际经过的中继公网 URL；直连或未知为缺省 / null。 */
  viaRelay?: string | null;
  /** 对端当前在线的中继 URL；多中继下可能为空数组。 */
  relayPresence?: string[];
  /** 当前链路的对端地址：`ws-secure` / `dc` 为对端主机，`relay` 为中继主机；未知为 null。 */
  peerAddress?: string | null;
  /** 当前这条链路建立的时刻（epoch 毫秒）；未知为 null。 */
  linkSinceAt?: number | null;
  /** peer_cache.last_seen_at（毫秒）；self 恒 null。旧入口不下发。 */
  lastSeenAt?: number | null;
  /** 对端广播的 ws 接入地址。 */
  endpoints?: string[];
  /** 最近一次直连尝试的失败原因；已直连或从未尝试为 null。 */
  directFailure?: MeshNodeDirectFailure | null;
  /** DataChannel 熔断器；冷却期间不再自动拨 DC。旧后端不下发。 */
  dcBreaker?: MeshNodeDcBreaker | null;
  /** DataChannel 快路径计数；非 dc 链路、未协商或旧后端为缺省 / null。 */
  dcFastPath?: MeshNodeDcFastPath | null;
  /** entry 到该节点全部打开的路径（live 在前）；self、未连接或旧后端为缺省 / 空数组。 */
  paths?: MeshNodePath[];
  version: string | null;
  direct_capable: boolean;
  inventory?: unknown;
  loggedIn: boolean;
  /** 入口记录的进行中长事务（卸载）；无则缺省或 null。 */
  operation?: MeshNodeOperation | null;
  /** 入口本机暂停了该成员。缺省 / 旧网关 / self 视为 false。 */
  paused?: boolean;
  ports?: MeshPortReach[];
}
