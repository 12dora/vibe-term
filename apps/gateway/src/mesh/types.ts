import type { AccessTokenScope, MeshNodeReach } from '@vibeterm/shared';
import type { LinkSession, LinkStream } from '@vibeterm/shared/link';
import type { MeshUplinkCtlMessage } from '@vibeterm/shared/uplink';

export type MeshNodeId = string;

/** Hosts `PeerServer` binds. Default is dual-stack. */
export type PeerBindHost = string | string[];
export { WILDCARD_IP_HOSTS as DEFAULT_PEER_BIND_HOSTS } from '@vibeterm/shared';

export type MeshIdentity = {
  nodeId: MeshNodeId;
  edSecretKey: Uint8Array;
};

export type UplinkStatus = {
  version: string;
  tmux: boolean;
  direct_capable: boolean;
  inventory: unknown;
  endpoints: unknown;
  peer_reach?: Record<string, 'ok' | 'refused' | 'timeout'>;
  /** 本机请求对端重探自己的世代；缺省 = 2.3.5 对端。 */
  peer_reach_epoch?: number;
};

export type KeyLogApplier = {
  head(userId: string, signal?: AbortSignal): Promise<{ seq: bigint; hash: Uint8Array }>;
  applyMany(
    userId: string,
    records: { bytes: Uint8Array; sig: Uint8Array }[],
    signal?: AbortSignal
  ): Promise<{ applied: number; error?: string }>;
  list?(
    userId: string,
    fromSeq: bigint,
    signal?: AbortSignal,
    limit?: number
  ): Promise<{ seq: bigint; bytes: Uint8Array; sig: Uint8Array }[]>;
};

export type KeyLogForkEvent = {
  userId: string;
  local: { seq: bigint; hash: Uint8Array };
  remote: { seq: bigint; hash: Uint8Array };
};

export type MeshScheduler = {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  interval(fn: () => void, ms: number): { clear: () => void };
};

export type UplinkState = 'offline' | 'connecting' | 'online';

/**
 * Path 1 data plane is a real WebRTC DataChannel in Phase 3 (B3-1).
 * Until then the peer-port WebSocket carries `SecureChannelLink` (`ws-secure`)
 * with the same handshake (`eph_x25519_pk`) and transcript `path: 'relay'` as
 * hub relay. `'dc'` is reserved for the DataChannel binding that includes
 * DTLS fingerprints — do not use it on the interim WS path.
 */
export type PeerTransportKind = 'ws-secure' | 'relay' | 'dc';

export type PeerReach = MeshNodeReach;

export type DispatchContext = {
  uid: string | null;
  viaNodeId: string;
  /** 入口转发过来的节点会话 id（已在流入口验过）。目标节点按它查这条浏览器连接。 */
  sid?: string | null;
  renewedExpiresAt?: number;
  /** 访问令牌调用方（流入口/守卫验过）：此时没有会话，管理路由必须拒绝。 */
  tokenId?: string | null;
  tokenScopes?: readonly AccessTokenScope[] | null;
};

/** Trusted mesh routing context for a Request built by `acceptHttpStream`. */
export const requestDispatchContext = new WeakMap<Request, DispatchContext>();

export type DispatchHttp = (request: Request, ctx: DispatchContext) => Promise<Response>;

export class NodeUnreachableError extends Error {
  readonly code = 'NODE_UNREACHABLE';
  readonly nodeId: string;

  constructor(nodeId: string, message?: string) {
    super(message ?? `node ${nodeId} is unreachable`);
    this.name = 'NodeUnreachableError';
    this.nodeId = nodeId;
  }
}

export class PeerHandshakeError extends Error {
  readonly code: 'unknown' | 'revoked' | 'bad_signature' | 'timeout' | 'protocol';

  constructor(code: PeerHandshakeError['code'], message: string) {
    super(message);
    this.name = 'PeerHandshakeError';
    this.code = code;
  }
}

export type HttpStreamOpenPayload = {
  type?: 'http';
  method: string;
  path: string;
  query?: string;
  headers?: Record<string, string>;
  origin: string;
  auth?: string | null;
  /** 入口已凭 PoP 头替这次服务端代发调用验过浏览器会话（只由入口写入，浏览器碰不到 OPEN）。 */
  popEntry?: boolean;
  /** 入口那条已验会话的 `sess_public_key`（b64url）；目标会话公钥相同才认 `popEntry`。 */
  popEntryPk?: string;
  /** 入口能转发 PoP（导航票据、ws 证明、代发担保）；目标节点据此才签 `pop_required` 会话。 */
  popForwarding?: boolean;
};

export type WsStreamOpenPayload = {
  type?: 'ws';
  auth: string;
  cid?: string;
  connectionId?: string;
  /** 分享页握手的 `?share=<shareId>`：节点端据此强制凭证与页面同一个分享。 */
  share?: string;
  /** 浏览器升级 URL 上的会话持有证明（`?pop=`）与去掉 `pop` 的原始查询串，目标节点据此验签。 */
  pop?: string;
  popQuery?: string;
  popForwarding?: boolean;
  /** 入口能力：认得节点回收空闲会话的终止关闭码 4408，会把它透给浏览器而不是 failover 重放。 */
  idleClose?: boolean;
};

export type TcpStreamOpenPayload = {
  type: 'tcp';
  /** A 侧映射 id；B 侧据此在 port_map_exports 里找放行记录。 */
  mapId: string;
  host: string;
  port: number;
};

export type InboundRelayHandler = (
  stream: LinkStream,
  fromNodeId: string,
  viaRelay?: string
) => void;

/**
 * `UplinkPool` 消费的上行客户端公开面。中继客户端（`RelayUplinkClient`）满足它，
 * 池子据此做 failover / probe / switch 而不绑死具体拨号实现。
 */
export type PooledUplink = {
  readonly identity: MeshIdentity;
  readonly userId: string;
  readonly uplinkUrl: string;
  readonly lastKeyLogHead: { seq: bigint; hash: Uint8Array } | null;
  state: UplinkState;
  link: LinkSession | null;
  lastConnectError: { reason: string; at: number } | null;
  onStateChange(cb: (state: UplinkState) => void): () => void;
  setOnRelayStream(handler: InboundRelayHandler | null): void;
  attemptConnect(signal?: AbortSignal): Promise<void>;
  connectWithLink(link: LinkSession, signal?: AbortSignal): Promise<void>;
  waitUntilClosed(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  sendCtl(msg: MeshUplinkCtlMessage): void;
  sendStatus(): void;
  sendStatusIfChanged(): boolean;
  openRelay(toNodeId: string): Promise<LinkStream>;
  queryKeyLogHead(): Promise<{ seq: bigint; hash: Uint8Array } | null>;
  queryKeyLogAt(
    seq: bigint,
    timeoutMs?: number
  ): Promise<{ bytes: Uint8Array; sig: Uint8Array } | null>;
  appendAndAck(
    record: { bytes: Uint8Array; sig: Uint8Array; force?: boolean },
    timeoutMs?: number,
    generation?: number
  ): Promise<{ ok: boolean; seq?: bigint; error?: string }>;
  requestCatchUpNow(): void;
};
