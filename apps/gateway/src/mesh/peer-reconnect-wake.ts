import type { LinkSession } from '@vibeterm/shared/link';
import type { PathRtt } from './path-estimator';
import { RELAY_PRESENCE_STALE_MS } from './relay-presence';
import type { PeerTransportKind } from './types';

/**
 * 短于中继 presence 陈旧窗口的离线不算重启。
 * relay/ws 会话 flap 是秒级，不走这里。
 */
export const DC_PRESENCE_ABSENCE_MS = RELAY_PRESENCE_STALE_MS;

export type PresenceGapEvent = 'absent' | 'returned' | 'unchanged';

export class RelayPresenceGap {
  private readonly absentSince = new Map<string, number>();

  observe(nodeId: string, online: boolean, now: number): PresenceGapEvent {
    if (!online) return this.markAbsent(nodeId, now);
    return this.markOnline(nodeId, now);
  }

  reset(nodeId?: string): void {
    if (nodeId) this.absentSince.delete(nodeId);
    else this.absentSince.clear();
  }

  private markAbsent(nodeId: string, now: number): PresenceGapEvent {
    if (!this.absentSince.has(nodeId)) this.absentSince.set(nodeId, now);
    return 'absent';
  }

  private markOnline(nodeId: string, now: number): PresenceGapEvent {
    const since = this.absentSince.get(nodeId);
    if (since == null) return 'unchanged';
    this.absentSince.delete(nodeId);
    if (now - since < DC_PRESENCE_ABSENCE_MS) return 'unchanged';
    return 'returned';
  }
}

export type PathRole = 'live' | 'standby' | 'retiring';

/** 一条打开的对端路径（session）。live / standby 都派发入站流、都心跳；retiring 只排空。 */
export type LivePeer = {
  session: LinkSession;
  peerNodeId: string;
  transport: PeerTransportKind;
  initiatedBy: string;
  generation: number;
  role: PathRole;
  rtt: PathRtt;
  /** 旧对端 RST pending-measure / parked 后暂停使用的截止时间（scheduler 时钟）。 */
  refusedUntil: number;
  streams: number;
  lastStreamAt: number;
  pingTimer: { clear: () => void } | null;
  missedPongs: number;
  lastInboundFrameAt: number;
  retiring: boolean;
  retireReason: string;
  retiredAt: number;
  zeroStreamsSince: number;
  gotQuiesceAck: boolean;
  gotPeerQuiesce: boolean;
  retireTimer: { clear: () => void } | null;
  finishRetired: boolean;
  lastAdvertisedStatusJson: string;
  unsubRtc: (() => void) | null;
  sendKey?: Uint8Array;
  recvKey?: Uint8Array;
  quiesceCapable: boolean;
  /** transport=relay 时实际经过的中继公网 URL；直连/ws-secure 为 undefined。 */
  viaRelay?: string;
  /** 本端已在这条 session 上发过 link.hello：每个方向只发一条。 */
  helloSent: boolean;
  remoteAddress: string | null;
  /** 路径评分（PathRtt 中位数）；未测量为 null。 */
  rttMs: number | null;
  pingSentAt: number | null;
  lastRttEmitAt: number;
  lastEmittedRttMs: number | null;
  linkSinceAt: number;
  /** 最近一次成为本端 live 的时间；dwell 用。 */
  liveSinceAt: number;
  dcAttemptId: string | null;
  /** DC 路径底层的 DataChannelLink；按实例判断是否已证明。 */
  dcLink?: { readonly proven?: boolean };
  /** 对端在 link.hello 里报过 reroll 能力。 */
  rerollCapable?: boolean;
  /** 对端在 link.hello 里报过 multi-path 能力。 */
  multiPathCapable?: boolean;
  /** 产出本条 DC 的 ICE epoch；ws-secure / relay 或旧路径未带回时缺省。 */
  rtcEpoch?: number;
};

const DRAIN_DROP_REASONS = new Set(['missed-pong', 'idle']);

export function isDrainRetireReason(reason: string): boolean {
  return DRAIN_DROP_REASONS.has(reason);
}
