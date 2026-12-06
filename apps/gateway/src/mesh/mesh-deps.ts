import {
  type AccessTokenScope,
  type MeshNode,
  type MeshNodeReach,
  type MeshNodeTransport,
  type VibeTermRoles,
  isStandaloneRoles,
} from '@vibeterm/shared';
import type { LinkSession } from '@vibeterm/shared/link';
import type { ShareScope } from '@vibeterm/shared/share';
import type { ClientIpHeader } from './client-ip-header';
import type { PathSwitchEvent } from './path-switch-events';
import type { CidrSet } from './trusted-proxy-cidrs';
import { type DispatchContext, requestDispatchContext } from './types';

export { isStandaloneRoles, requestDispatchContext };
export type { DispatchContext };
export type { MeshRouteModeStore } from './route-mode-store';

export const MESH_VIA_SELF = 'self';

export {
  CONNECTION_HEADER,
  SESSION_RENEWED_HEADER,
  SET_SESSION_HEADER,
} from '@vibeterm/shared/http/mesh-headers';

export const LOGIN_RATE_LIMIT = 10;
export const LOGIN_RATE_WINDOW_MS = 60_000;
/** TOTP 错码专用桶：比登录失败总预算更紧，按 uid 计。 */
export const TOTP_FAIL_LIMIT = 5;
export const TOTP_FAIL_WINDOW_MS = 15 * 60 * 1000;
/** 连续窗口锁定期的 2^n 指数上限：15 min × 2^5 = 8 h。 */
export const TOTP_LOCK_MAX_SHIFT = 5;
/** 与 `verifyTotpCode` 的 ±1 step（共 3 步、每步 30 s）对齐。 */
export const TOTP_REPLAY_TTL_MS = 90_000;
export const LOGIN_CHALLENGE_TTL_MS = 60_000;
export const PASSKEY_REGISTER_TTL_MS = 60_000;
export const RTC_AUTHORIZE_TTL_MS = 120_000;
export const WS_SESSION_VERIFY_MS = 5 * 60 * 1000;
/** 分享连接的凭证复验周期：比常规会话短，终止后最迟一帧内断开。 */
export const SHARE_WS_VERIFY_MS = 60 * 1000;
export const AUTH_401_BODY_LIMIT = 64 * 1024;
export const STREAM_FAILOVER_BACKOFF_MS = [0, 50, 100, 200, 400, 800, 1600, 3200, 6400] as const;
export const STREAM_FAILOVER_MAX_ATTEMPTS = STREAM_FAILOVER_BACKOFF_MS.length;
export const STREAM_FAILOVER_RESUME_WAIT_MS = 8_000;
export const HTTP_FAILOVER_MAX_ATTEMPTS = 4;
/** failover 期间泵队列上限；溢出关闭浏览器侧连接（1011 / STREAM_QUEUE_OVERFLOW_REASON），不静默丢帧。 */
export const STREAM_QUEUE_MAX_FRAMES = 256;
export const STREAM_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
export const STREAM_QUEUE_OVERFLOW_REASON = 'forward-queue-overflow';
export const MESH_WS_BACKPRESSURE_LIMIT_BYTES = 1_048_576;

export const MESH_WS_KIND = 'mesh-event';
export const MESH_FORWARD_WS_KIND = 'mesh-forward-ws';
export const MESH_EXEC_FORWARD_KIND = 'exec-forward';
export const MESH_REJECT_4401_KIND = 'mesh-reject-4401';
export const MESH_GATEWAY_WS_KIND = 'gateway-ws';
export const MESH_SHARE_WS_KIND = 'gateway-share-ws';
export const WS_CLOSE_LOGIN_REQUIRED = 4401;

export type MeshRoles = VibeTermRoles;

export type PeerReachKind = MeshNodeReach;

export type PeerTransportKind = Exclude<MeshNodeTransport, null>;

export type NodeEventStatus = 'online' | 'offline' | 'revoked';

export type NodeEventPayload = {
  nodeId: string;
  status: NodeEventStatus;
  reach?: MeshNode['reach'];
  transport?: MeshNode['transport'];
  rttMs?: MeshNode['rttMs'];
  inventory?: string | null;
  version?: MeshNode['version'];
  direct_capable?: MeshNode['direct_capable'];
  name?: MeshNode['name'];
  viaRelay?: MeshNode['viaRelay'];
  relayPresence?: MeshNode['relayPresence'] | null;
  /** 进程内诊断；WS NODE_EVENT 帧暂不编码该字段（mesh-routes 超出本变更范围）。 */
  dcBreaker?: MeshNode['dcBreaker'];
  /** 入口本机暂停偏好；缺席表示本帧不改客户端已有值。 */
  paused?: MeshNode['paused'];
};

export type PeerLinkPurpose = 'user' | 'management';

export type PeerLinkGetOpts = { purpose?: PeerLinkPurpose };

export type PeerLinkProvider = {
  getLink(nodeId: string, opts?: PeerLinkGetOpts): Promise<LinkSession>;
  listReach(): Map<string, PeerReachKind>;
  listUplinkOnline?(): ReadonlySet<string>;
  transportOf?(nodeId: string): PeerTransportKind | null;
  /** 当前 live 会话（不拨号）；A15 顺延迁移据此确认目标仍是 live。 */
  liveLinkOf?(nodeId: string): LinkSession | null;
  rttOf?(nodeId: string): number | null;
  rttForNode?(nodeId: string): number;
  rttForLink?(link: LinkSession): number;
  viaRelayOf?(nodeId: string): string | null;
  relayPresenceOf?(nodeId: string): string[] | undefined;
  linkSinceAtOf?(nodeId: string): number | null;
  onNodeEvent(cb: (event: NodeEventPayload) => void): () => void;
  /** 选路换了 live（A15）：入口转发把旧 live 上可续传的 ws 长流迁过去。 */
  onPathSwitch?(cb: (event: PathSwitchEvent) => void): () => void;
};

export type HttpStreamOpen = {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  origin: string;
  auth: string | null;
};

export type OpenedWsStream = {
  send(bytes: Uint8Array): Promise<void>;
  onMessage(cb: (bytes: Uint8Array) => void): void;
  onClose(cb: (info: { code?: number; reason?: string }) => void): void;
  close(code?: number, reason?: string): void;
  muxStreamId?: number;
};

export type StreamOpener = {
  openHttpStream(
    link: LinkSession,
    open: HttpStreamOpen,
    body: ReadableStream<Uint8Array> | null,
    signal: AbortSignal
  ): Promise<Response>;
  openWsStream(
    link: LinkSession,
    auth: string,
    cid?: string,
    share?: string,
    pop?: WsStreamPop
  ): Promise<OpenedWsStream>;
};

/** 浏览器升级 URL 上的会话持有证明，入口原样交给目标节点验签（failover 重开流时同样带上）。 */
export type WsStreamPop = { proof: string; query: string };

export type KeyLogPublishAck = { ok: true; seq: bigint | number } | { ok: false; error: string };

export type KeyLogPublisher = {
  publish(record: { bytes: Uint8Array; sig: Uint8Array }): Promise<void> | void;
  publishAndAck?(record: { bytes: Uint8Array; sig: Uint8Array }): Promise<KeyLogPublishAck>;
  queryKeyLogHead?(): Promise<{ seq: bigint | number; hash: Uint8Array } | null>;
  queryKeyLogAt?(seq: bigint): Promise<{ bytes: Uint8Array; sig: Uint8Array } | null>;
};

export type DtlsFingerprint = {
  algorithm: string;
  value: string;
};

export type RtcAuthorizeBrowserInput = {
  rtcSession: string;
  uid: string;
  via: string;
  sid?: string;
  connectionId?: string;
  fpBrowser: DtlsFingerprint;
};

export type RtcAuthorizeBrowserResult = {
  nonce: Uint8Array;
  fpNode: DtlsFingerprint;
};

export type RtcFingerprintProvider = {
  authorizeBrowser(
    input: RtcAuthorizeBrowserInput,
    opts?: { signal?: AbortSignal }
  ): RtcAuthorizeBrowserResult | null | Promise<RtcAuthorizeBrowserResult | null>;
};

export type RtcSignalMessage = {
  rtcSession: string;
  from: 'browser' | 'node';
  to: string;
  sdp?: string | null;
  candidate?: string | null;
};

export type RtcSignalOwner = {
  uid: string;
  sid: string;
};

export type RtcSignalRouter = {
  send(signal: RtcSignalMessage, owner?: RtcSignalOwner): void;
  subscribe(cb: (signal: RtcSignalMessage, browserSessionId?: string) => void): () => void;
};

export type CachedRtcConfig = {
  stun: string[];
  turn: unknown;
  source?: 'node-custom' | 'node-disabled' | 'relay-custom' | 'builtin';
  probes?: unknown;
};

export type RtcConfigProvider = {
  getRtcConfig(): CachedRtcConfig | null;
};

export type MeshRtcDeps = {
  fingerprint?: RtcFingerprintProvider;
  signals?: RtcSignalRouter;
  config?: RtcConfigProvider;
};

export type ConnectionLookupResult =
  | { ok: true; connectionId: string }
  | { ok: false; code: 'NO_CONNECTION' | 'MULTIPLE_CONNECTIONS' };

export type ConnectionLookup = (input: {
  sid: string;
  via: string;
  connectionId?: string | null;
  cid?: string | null;
}) => ConnectionLookupResult;

export type MeshRequestContext = {
  via: string;
  auth?: string | null;
  clientIp?: string;
  selfRewrite?: string;
  sid?: string | null;
  uid?: string | null;
  renewedExpiresAt?: number;
  trustProxy?: boolean;
  clientIpHeader?: ClientIpHeader;
  trustedProxyCidrs?: CidrSet;
  tokenId?: string | null;
  tokenScopes?: readonly AccessTokenScope[] | null;
};

export type MeshRewritten = { rewritten: Request };

export type MeshHandleResult = Response | MeshRewritten | null | undefined;

const requestContext = new WeakMap<Request, MeshRequestContext>();

type TokenFields = Pick<MeshRequestContext, 'tokenId' | 'tokenScopes'>;

/** 令牌字段合并：优先 primary，缺失回退 fallback；没有 tokenId 时整体省略。 */
export function mergeTokenFields(primary?: TokenFields, fallback?: TokenFields): TokenFields {
  const tokenId = primary?.tokenId ?? fallback?.tokenId ?? null;
  if (!tokenId) return {};
  return { tokenId, tokenScopes: primary?.tokenScopes ?? fallback?.tokenScopes ?? [] };
}

export function setMeshRequestContext(req: Request, ctx: MeshRequestContext): void {
  requestContext.set(req, ctx);
  const existing = requestDispatchContext.get(req);
  const sid = ctx.auth ?? ctx.sid ?? existing?.sid ?? null;
  const renewedExpiresAt = ctx.renewedExpiresAt ?? existing?.renewedExpiresAt;
  requestDispatchContext.set(req, {
    uid: ctx.uid ?? existing?.uid ?? null,
    viaNodeId: ctx.via,
    ...(sid ? { sid } : {}),
    ...mergeTokenFields(ctx, existing),
    ...(renewedExpiresAt !== undefined ? { renewedExpiresAt } : {}),
  });
}

export function getMeshRequestContext(req: Request): MeshRequestContext {
  const local = requestContext.get(req);
  const dispatch = requestDispatchContext.get(req);
  const via = dispatch?.viaNodeId ?? local?.via ?? MESH_VIA_SELF;
  return {
    via,
    auth: local?.auth,
    clientIp: local?.clientIp,
    selfRewrite: local?.selfRewrite,
    sid: local?.sid ?? null,
    uid: dispatch?.uid ?? local?.uid ?? null,
    renewedExpiresAt: dispatch?.renewedExpiresAt ?? local?.renewedExpiresAt,
    trustProxy: local?.trustProxy,
    clientIpHeader: local?.clientIpHeader,
    trustedProxyCidrs: local?.trustedProxyCidrs,
    tokenId: dispatch?.tokenId ?? local?.tokenId ?? null,
    tokenScopes: dispatch?.tokenScopes ?? local?.tokenScopes ?? null,
  };
}

export function isMeshRewritten(value: unknown): value is MeshRewritten {
  return (
    typeof value === 'object' &&
    value !== null &&
    'rewritten' in value &&
    (value as MeshRewritten).rewritten instanceof Request
  );
}

export type MeshUpgradeServer = {
  upgrade(req: Request, options?: { data?: unknown }): boolean;
};

export type MeshSocketKind =
  | typeof MESH_WS_KIND
  | typeof MESH_FORWARD_WS_KIND
  | typeof MESH_REJECT_4401_KIND
  | typeof MESH_GATEWAY_WS_KIND
  | typeof MESH_SHARE_WS_KIND;

export type MeshSocketData = {
  kind: MeshSocketKind;
  nodeId?: string;
  auth?: string | null;
  token?: string;
  sid?: string | null;
  uid?: string | null;
  via?: string;
  cid?: string;
  /** 4401 拒绝连接的关闭原因；缺省 NODE_LOGIN_REQUIRED。 */
  closeReason?: string;
  /** 拒绝连接的关闭码；缺省 WS_CLOSE_LOGIN_REQUIRED（分享已结束时为 4410）。 */
  closeCode?: number;
  /** 分享连接：作用域、访问记录 id、原始 token 与上次复验时刻。 */
  scope?: ShareScope;
  accessId?: string;
  shareToken?: string;
  shareVerifiedAt?: number;
};

export type MeshServerWebSocket = {
  data: MeshSocketData;
  readyState?: number;
  send(data: Uint8Array | ArrayBuffer | ArrayBufferView | string): number | undefined;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
};

export function parseSetSessionHeader(value: string): { sid: string; maxAgeSec: number } | null {
  const split = value.indexOf(';');
  if (split === -1) return null;
  const sid = value.slice(0, split).trim();
  const maxAgeSec = Number(value.slice(split + 1).trim());
  if (!Number.isFinite(maxAgeSec)) return null;
  return { sid, maxAgeSec };
}

export const LOGIN_LIMITER_MAX_KEYS = 10_000;
export const LOGIN_LIMITER_PRUNE_EVERY = 256;
export const CHALLENGE_RATE_LIMIT = 60;
/** 用户名最长 64 ASCII，user id 为 UUID；256 字节留余量，拒绝攻击者塞进 store / limiter 的超长 uid。 */
export const AUTH_UID_MAX_BYTES = 256;
