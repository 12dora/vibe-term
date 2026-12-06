import {
  DC_UNSTABLE_BACKOFF_CAP_MS,
  DC_UNSTABLE_BACKOFF_MS,
  PEER_RETIRE_MAX_MS,
  PEER_RETIRE_MIN_MS,
  PEER_RETIRE_QUIET_MS,
  type PeerManagerState,
} from './peer-manager-state';
import { isOpenPath } from './peer-paths';
import type { LivePeer } from './peer-reconnect-wake';
import {
  RTC_DIAL_BREAKER_HEALTHY_MS,
  classifyRtcDialFailure,
  isIntentionalDcLoss,
} from './rtc/rtc-dial-breaker';
import { rtcLog } from './rtc/rtc-log';

/** link.hello 能力位：对端会把中继留到 DC 稳住，并按短命夭折升级冷却。2.9.0 起广告。 */
export const DC_STABLE_HOLD_CAP = 'dc-stable-hold';

const stableHoldPeers = new Set<string>();

export function notePeerDcStableHold(peerId: string): void {
  stableHoldPeers.add(peerId);
}

export function peerSupportsDcStableHold(peerId: string): boolean {
  return stableHoldPeers.has(peerId);
}

export function resetDcStableHoldForTests(): void {
  stableHoldPeers.clear();
}

/** 通道已经建立之后的断开。这是路径/存活损失，不是「拨号没连上」。 */
const POST_ESTABLISH_DC_LOSS = new Set([
  'channel-closed',
  'liveness-timeout',
  'missed-pong',
  'fast-path-desync',
]);

const muxProven = new WeakSet<LivePeer>();

export function isPostEstablishDcLoss(reason: string): boolean {
  return POST_ESTABLISH_DC_LOSS.has(reason);
}

/** 按 DataChannelLink 实例判断：liveness pong 或 mux ping/pong 任一到过即已证明。 */
export function isLiveDcProven(live: LivePeer): boolean {
  return muxProven.has(live) || live.dcLink?.proven === true;
}

/** mux 入站 pong。只记在这条路径上，不影响同对端其它 DC。 */
export function noteLiveDcProof(live: LivePeer): void {
  if (live.transport === 'dc') muxProven.add(live);
}

export function shouldFinishReplacedRetire(
  live: LivePeer,
  elapsed: number,
  quietFor: number
): boolean {
  return (
    (live.gotQuiesceAck && live.gotPeerQuiesce) ||
    elapsed >= PEER_RETIRE_MAX_MS ||
    (elapsed >= PEER_RETIRE_MIN_MS && quietFor >= PEER_RETIRE_QUIET_MS)
  );
}

/** 第 1 次 60s，之后翻倍，封顶 30min。 */
export function unstableCooldownMs(strike: number): number {
  if (strike <= 0) return 0;
  const exp = Math.min(strike - 1, 16);
  return Math.min(DC_UNSTABLE_BACKOFF_MS * 2 ** exp, DC_UNSTABLE_BACKOFF_CAP_MS);
}

export class UnstableDcBackoff {
  private readonly level = new Map<string, number>();

  /**
   * 建连后寿命短于 RTC_DIAL_BREAKER_HEALTHY_MS 记一笔，不论有没有证明过。
   * 返回本次应交给 noteUnstable 的冷却；0 表示这次不冷却。
   * 只有 noteHealthy 清连击。
   */
  noteShortLife(peer: string, lifetimeMs: number): number {
    if (lifetimeMs >= RTC_DIAL_BREAKER_HEALTHY_MS) return 0;
    const next = (this.level.get(peer) ?? 0) + 1;
    this.level.set(peer, next);
    return unstableCooldownMs(next);
  }

  noteHealthy(peer: string): void {
    this.level.delete(peer);
  }

  clearAll(): void {
    this.level.clear();
  }
}

/** 对端主动拆路径前发的 link.route-close 原因；含 2.21.1 旧版本的选路关闭原因。 */
const ROUTE_CLOSE_REASONS = new Set([
  'route-relay',
  'dc-promote-reject',
  'dc-promote-backoff',
  'route-measure-reject',
]);
export const ROUTE_CLOSE_DEFAULT_MS = 60_000;

const routeClosedPaths = new WeakSet<LivePeer>();

/**
 * 对端拆这条 DC 路径前的通知：立即按对端给的 retryAfter 冷却再拨 DC（不等路径真正关闭：
 * 随后的 link.quiesce 会让这条路径先进退役，关闭时已不再走 closePath）；随后的断开不计失败。
 */
export function noteIncomingRouteClose(
  breaker: { noteRemoteRefusal(peer: string, until: number | null): void },
  live: LivePeer,
  msg: Record<string, unknown>,
  now: number
): void {
  if (live.transport !== 'dc') return;
  const reason = typeof msg.reason === 'string' ? msg.reason : '';
  if (!ROUTE_CLOSE_REASONS.has(reason)) return;
  const raw = msg.retryAfterMs;
  const retryAfterMs =
    typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : ROUTE_CLOSE_DEFAULT_MS;
  routeClosedPaths.add(live);
  breaker.noteRemoteRefusal(live.peerNodeId, now + retryAfterMs);
}

/** 对端预告过拆这条路径（或本身是主动拆链原因）：随后的 channel-closed 不计失败。 */
export function applyRouteCloseCooldown(live: LivePeer | undefined, reason: string): boolean {
  const marked = live != null && routeClosedPaths.has(live);
  if (live) routeClosedPaths.delete(live);
  return isIntentionalDcLoss(reason) || marked;
}

export type UnstableHealthyTimers = Map<LivePeer, { clear(): void }>;

/** 清掉某对端（或全部，peer 缺省）DC 路径的 healthy 定时器。 */
export function clearUnstableHealthyTimer(handles: UnstableHealthyTimers, peer?: string): void {
  for (const [path, handle] of [...handles]) {
    if (peer != null && path.peerNodeId !== peer) continue;
    handle.clear();
    handles.delete(path);
  }
}

/** 每条 DC 路径各自计时：活过 healthy 窗口才清连击。路径关了的定时器作废；重掷出的新 DC 不覆盖旧的。 */
export function armUnstableHealthyTimer(
  state: PeerManagerState,
  unstable: UnstableDcBackoff,
  handles: UnstableHealthyTimers,
  live: LivePeer
): void {
  handles.get(live)?.clear();
  const peer = live.peerNodeId;
  const attempt = live.dcAttemptId;
  const handle = state.scheduler.interval(() => {
    handle.clear();
    handles.delete(live);
    if (!isOpenPath(state, live) || live.dcAttemptId !== attempt) return;
    unstable.noteHealthy(peer);
  }, RTC_DIAL_BREAKER_HEALTHY_MS);
  handles.set(live, handle);
}

export type DcDropBreaker = {
  noteFailure(peer: string, kind: string, attemptId?: string, now?: number): void;
  noteUnstable?(peer: string, cooldownMs: number, now?: number): void;
  noteChannelLost?(peer: string, attemptId?: string): void;
};

export function settleEstablishedDcDrop(input: {
  breaker: DcDropBreaker;
  unstable: UnstableDcBackoff;
  peer: string;
  reason: string;
  attemptId: string | null;
  live: LivePeer | undefined;
  now: number;
}): void {
  input.breaker.noteChannelLost?.(input.peer, input.attemptId ?? undefined);
  if (countEstablishedDropAsDialFailure(input)) {
    input.breaker.noteFailure(
      input.peer,
      classifyRtcDialFailure(input.reason),
      input.attemptId ?? undefined,
      input.now
    );
    return;
  }
  const cooldown = input.unstable.noteShortLife(input.peer, dcLifetimeMs(input));
  if (cooldown > 0) input.breaker.noteUnstable?.(input.peer, cooldown, input.now);
}

/** 旧对端不会留中继，短命断开仍按拨号失败累计。认能力位的对端走不稳定冷却。 */
function countEstablishedDropAsDialFailure(input: {
  peer: string;
  reason: string;
}): boolean {
  if (!isPostEstablishDcLoss(input.reason)) return true;
  return !peerSupportsDcStableHold(input.peer);
}

function dcLifetimeMs(input: { live: LivePeer | undefined; now: number }): number {
  if (!input.live) return 0;
  return Math.max(0, input.now - input.live.linkSinceAt);
}

export function logDcDrop(live: LivePeer | undefined, reason: string, now: number): void {
  if (!live || live.transport !== 'dc') return;
  rtcLog('dc drop', {
    peer: live.peerNodeId,
    reason,
    attempt: live.dcAttemptId,
    proven: isLiveDcProven(live),
    lifetime_ms: Math.max(0, now - live.linkSinceAt),
  });
}
