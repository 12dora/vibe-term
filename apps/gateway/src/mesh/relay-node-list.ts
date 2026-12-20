import { decodeBase64url, encodeBase64url } from '@vibeterm/shared/auth';
import {
  type RelayCtlMessage,
  type RelayListNode,
  type RelayStatusBlob,
  decodeRelayRtcBlob,
  decodeRelayStatusBlob,
  encodeRelayRtcBlob,
  encodeRelayStatusBlob,
  openEnvelope,
  relaySeqFromWire,
  sealEnvelope,
} from '@vibeterm/shared/relay';
import type { UserStore } from '../auth/user-store';
import { jsonStable } from './ctl';
import { jsonText } from './json-text';
import { stamp } from './mesh-log';
import {
  notifyRelayCapabilityChanged,
  peerCapabilitiesChanged,
  tagRelayCapabilityChanges,
} from './peer-capability-change';
import { sanitizeEndpoints } from './peer-endpoint-parse';
import { ingestPeerReachEpoch, ingestPeerReachMap, ingestTurnOk } from './port-reach';
import type { RelaySecrets } from './relay-secrets';
import type { UplinkStatus } from './types';
import type { UplinkCtlMessage, UplinkEnrollRedeemed, UplinkNodeList } from './uplink-protocol';

export type RelayListContext = {
  selfNodeId: string;
  userId: string;
  userStore: UserStore;
  secrets: RelaySecrets;
  now: number;
  /** 这份 `relay.list` 来自哪条中继；`turn_ok` 按此分桶。 */
  relayUrl?: string;
  /** 写缓存时能力变了就回调。不依赖这份名单之后有没有人读 tag。 */
  onCapabilitiesChanged?: (nodeId: string) => void;
};

type ListEntry = UplinkNodeList['nodes'][number];

const relayListBoots = new WeakMap<object, string>();

export function tagRelayListBoot(list: object, boot: string): void {
  relayListBoots.set(list, boot);
}

export function relayListBoot(list: object): string | null {
  return relayListBoots.get(list) ?? null;
}

async function openStatusBlob(
  node: RelayListNode,
  secrets: RelaySecrets
): Promise<RelayStatusBlob | null> {
  if (!node.blob) return null;
  const epoch = node.epoch ?? node.blob.epoch;
  if (epoch === undefined) return null;
  const key = await secrets.metaKey(epoch);
  if (!key) return null;
  try {
    return decodeRelayStatusBlob(await openEnvelope(key, 'status', node.blob));
  } catch {
    // 旧世代或不属于本租户的块：跳过，不影响其它节点
    return null;
  }
}

/** 解不开状态块时只能吃本地 `peer_cache`：`direct_capable` 也在封里，中继不再明文带。 */
function entryFromCache(node: RelayListNode, ctx: RelayListContext): ListEntry {
  const peer = ctx.userStore.getPeer(node.id);
  return {
    id: node.id,
    name: peer?.name ?? node.id,
    online: node.online,
    endpoints: safeJson(peer?.endpointsJson, []),
    inventory: safeJson(peer?.inventoryJson, null),
    direct_capable: peer?.directCapable ?? false,
    version: peer?.version ?? null,
  };
}

/**
 * `relay.list` → 与 peer `node.list` 同形状的列表，顺带把解出的状态块写进 `peer_cache`。
 * 解不开（世代未知/被排除）的节点只保留在线标志。
 * 能力变化必须在 upsert 之前比较：这份名单随后才会进 `onNodeList`。
 */
export async function relayListToNodeList(
  msg: Extract<RelayCtlMessage, { t: 'relay.list' }>,
  ctx: RelayListContext
): Promise<UplinkNodeList> {
  const nodes: ListEntry[] = [];
  const changed: string[] = [];
  for (const node of msg.nodes) {
    if (node.status !== 'admitted') continue;
    if (node.id === ctx.selfNodeId) continue;
    const cert = ctx.userStore.getCert(node.id);
    if (!cert || !ctx.userId || cert.userId !== ctx.userId || cert.revokedLogSeq != null) continue;
    const blob = await openStatusBlob(node, ctx.secrets);
    if (!blob) {
      nodes.push(entryFromCache(node, ctx));
      continue;
    }
    nodes.push(cacheAdmittedRelayNode(node, blob, ctx, msg.version, changed));
  }
  const list: UplinkNodeList = {
    t: 'node.list',
    version: msg.version,
    key_log_head: { seq: relaySeqFromWire(msg.key_log_head_seq), hash: new Uint8Array(32) },
    rtc: { stun: msg.rtc.stun, turn: msg.rtc.turn },
    nodes,
  };
  tagRelayCapabilityChanges(list, changed);
  return list;
}

function notifyCachedCapability(
  changed: boolean,
  nodeId: string,
  onChanged: RelayListContext['onCapabilitiesChanged']
): void {
  if (!changed) return;
  try {
    notifyRelayCapabilityChanged(nodeId, onChanged);
  } catch {
    /* 过期的 rearm 不能打断已经写入的 peer_cache */
  }
}

function relayLastSeenAt(
  online: boolean,
  existing: { lastSeenAt: number | null } | null | undefined,
  now: number
): number | null {
  if (online) return now;
  return existing?.lastSeenAt ?? null;
}

function cacheAdmittedRelayNode(
  node: Extract<RelayCtlMessage, { t: 'relay.list' }>['nodes'][number],
  blob: RelayStatusBlob,
  ctx: RelayListContext,
  listVersion: number,
  changed: string[]
): ListEntry {
  const version = blob.version || null;
  const inventoryJson = jsonText(blob.inventory);
  const existing = ctx.userStore.getPeer(node.id);
  const capsChanged = peerCapabilitiesChanged(existing, {
    version,
    directCapable: blob.direct_capable,
    inventoryJson,
  });
  if (capsChanged) changed.push(node.id);
  const keepCaps = existing != null && !capsChanged;
  const endpoints = sanitizeEndpoints(blob.endpoints);
  ctx.userStore.upsertPeer({
    nodeId: node.id,
    name: blob.name || node.id,
    endpointsJson: jsonText(endpoints),
    inventoryJson: keepCaps ? existing.inventoryJson : inventoryJson,
    directCapable: keepCaps ? existing.directCapable : blob.direct_capable,
    lastSeenAt: relayLastSeenAt(node.online, existing, ctx.now),
    listVersion,
    version: keepCaps ? existing.version : version,
  });
  ingestPeerReachMap(node.id, blob.peer_reach, ctx.selfNodeId);
  ingestPeerReachEpoch(node.id, blob.peer_reach_epoch);
  if (ctx.relayUrl) ingestTurnOk(node.id, blob.turn_ok, ctx.relayUrl);
  notifyCachedCapability(capsChanged, node.id, ctx.onCapabilitiesChanged);
  return {
    id: node.id,
    name: blob.name || node.id,
    online: node.online,
    endpoints,
    inventory: blob.inventory,
    direct_capable: blob.direct_capable,
    version,
    ...(blob.rtt_ms != null ? { rtt_ms: blob.rtt_ms } : {}),
  } as ListEntry;
}

export async function relayRtcToSignal(
  msg: Extract<RelayCtlMessage, { t: 'relay.rtc' }>,
  secrets: RelaySecrets
): Promise<Extract<UplinkCtlMessage, { t: 'rtc.signal' }> | null> {
  const epoch = msg.enc.epoch ?? secrets.currentMetaEpoch();
  const key = await secrets.metaKey(epoch);
  if (!key) return null;
  try {
    const blob = decodeRelayRtcBlob(await openEnvelope(key, 'rtc', msg.enc));
    return {
      t: 'rtc.signal',
      rtcSession: msg.rtcSession,
      from: msg.from,
      to: msg.to,
      ...(blob.sdp ? { sdp: blob.sdp } : {}),
      ...(blob.candidate ? { candidate: blob.candidate } : {}),
    };
  } catch {
    console.warn(stamp(`[relay] rtc blob undecryptable epoch=${epoch}`));
    return null;
  }
}

/** 收到中继的 `relay.rtc`：解密后交给既有 RTC 路由；解不开就丢（旧世代 / 不属于本租户）。 */
export async function acceptRelayRtcSignal(
  msg: Extract<RelayCtlMessage, { t: 'relay.rtc' }>,
  secrets: RelaySecrets,
  onSignal: (signal: Extract<UplinkCtlMessage, { t: 'rtc.signal' }>) => void
): Promise<void> {
  const signal = await relayRtcToSignal(msg, secrets);
  if (signal) onSignal(signal);
}

/** 本机 `rtc.signal` → 封装后发给中继；封不上（无 K_meta）就静默丢弃。 */
export async function emitRelayRtcSignal(
  msg: Extract<UplinkCtlMessage, { t: 'rtc.signal' }>,
  secrets: RelaySecrets,
  send: (out: Extract<RelayCtlMessage, { t: 'relay.rtc' }>) => void
): Promise<void> {
  try {
    const out = await sealRelayRtcSignal(msg, secrets);
    if (out) send(out);
  } catch (err) {
    console.warn(stamp(`[relay] rtc seal failed err=${err instanceof Error ? err.message : err}`));
  }
}

export async function sealRelayRtcSignal(
  msg: Extract<UplinkCtlMessage, { t: 'rtc.signal' }>,
  secrets: RelaySecrets
): Promise<Extract<RelayCtlMessage, { t: 'relay.rtc' }> | null> {
  const meta = await secrets.currentMetaKey();
  if (!meta) return null;
  const plain = encodeRelayRtcBlob({
    ...(msg.sdp ? { sdp: msg.sdp } : {}),
    ...(msg.candidate ? { candidate: msg.candidate } : {}),
  });
  return {
    t: 'relay.rtc',
    rtcSession: msg.rtcSession,
    from: msg.from,
    to: msg.to,
    enc: await sealEnvelope(meta.key, 'rtc', plain, meta.epoch),
  };
}

function safeJson(raw: string | null | undefined, fallback: unknown): unknown {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function relayStatusBlobOf(
  status: UplinkStatus,
  name: string,
  rttMs?: number | null,
  extras?: { turn_ok?: boolean }
): RelayStatusBlob {
  const rtt =
    typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0
      ? Math.round(rttMs)
      : undefined;
  const peerReach = status.peer_reach;
  const reachEpoch = status.peer_reach_epoch;
  return {
    name,
    version: status.version,
    tmux: status.tmux,
    direct_capable: status.direct_capable,
    inventory: status.inventory,
    endpoints: status.endpoints,
    ...(rtt !== undefined ? { rtt_ms: rtt } : {}),
    ...(peerReach && Object.keys(peerReach).length > 0 ? { peer_reach: peerReach } : {}),
    ...(extras?.turn_ok !== undefined ? { turn_ok: extras.turn_ok } : {}),
    ...(reachEpoch ? { peer_reach_epoch: reachEpoch } : {}),
  };
}

/** 用当前世代的 K_meta 封装状态块；没有可用密钥（尚未拿到 K_meta）时返回 null。 */
export async function buildRelayStatusMessage(
  secrets: RelaySecrets,
  status: UplinkStatus,
  name: string,
  rttMs?: number | null,
  extras?: { turn_ok?: boolean }
): Promise<{ msg: Extract<RelayCtlMessage, { t: 'relay.status' }>; json: string } | null> {
  const meta = await secrets.currentMetaKey();
  if (!meta) return null;
  const blob = relayStatusBlobOf(status, name, rttMs, extras);
  const sealed = await sealEnvelope(meta.key, 'status', encodeRelayStatusBlob(blob), meta.epoch);
  return {
    msg: { t: 'relay.status', blob: sealed, epoch: meta.epoch },
    json: jsonStable(blob),
  };
}

export function toUplinkEnrollRedeemed(
  msg: Extract<RelayCtlMessage, { t: 'enroll.redeemed' }>
): UplinkEnrollRedeemed | null {
  try {
    return {
      t: 'enroll.redeemed',
      certificate: decodeBase64url(msg.certificate),
      cert_sig: decodeBase64url(msg.cert_sig),
      enroll_pk: decodeBase64url(msg.enroll_pk),
      nodeId: msg.node_id,
    };
  } catch {
    return null;
  }
}

/**
 * 归一化中继的 `enroll.redeemed` 并把证书写回本地 `enrollment_tokens`。
 * 中继不带 entry_sid（它不知道是哪台机器发起的加节点），不落库的话
 * `GET /api/mesh/relay/enrollments/:id` 会永远停在 pending，
 * 租户主节点也就拿不到证书去签 `admit-node`。
 */
export function acceptRelayEnrollRedeemed(
  userStore: UserStore,
  msg: Extract<RelayCtlMessage, { t: 'enroll.redeemed' }>,
  now: number
): UplinkEnrollRedeemed | null {
  const normalized = toUplinkEnrollRedeemed(msg);
  if (!normalized) {
    console.warn(stamp('[relay] malformed enroll.redeemed'));
    return null;
  }
  try {
    if (persistRelayEnrollRedeemed(userStore, normalized, now) === 'expired') {
      return null;
    }
  } catch (err) {
    console.warn(stamp(`[relay] enroll.redeemed persist failed err=${String(err)}`));
  }
  return normalized;
}

function persistRelayEnrollRedeemed(
  userStore: UserStore,
  msg: UplinkEnrollRedeemed,
  now: number
): 'consumed' | 'expired' | 'ignored' {
  const token = userStore.getEnrollmentTokenByEnrollPublicKey(msg.enroll_pk);
  if (!token) return 'ignored';
  if (token.expiresAt <= now) return 'expired';
  if (token.usedAt !== null) return 'ignored';
  let stored: Record<string, unknown>;
  try {
    stored = JSON.parse(token.authorizationJson) as Record<string, unknown>;
  } catch {
    return 'ignored';
  }
  const consumed = userStore.consumeEnrollmentToken(msg.enroll_pk, {
    nodeId: msg.nodeId,
    now,
    authorizationJson: JSON.stringify({
      ...stored,
      certificate_b64: encodeBase64url(msg.certificate),
      cert_sig_b64: encodeBase64url(msg.cert_sig),
      node_id: msg.nodeId,
    }),
  });
  return consumed !== null ? 'consumed' : 'ignored';
}
