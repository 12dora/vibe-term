import { RTT_EVENT_MIN_INTERVAL_MS, rttChangedMaterially } from './address-class';
import { missedPongExceeded } from './peer-manager-state';
import type { LivePeer } from './peer-reconnect-wake';

export type PeerPingStep = 'skip' | 'ping' | 'drop';

/**
 * live / standby 每条都心跳；退役中的 DC 也心跳，路径死了就关掉，不挂到 30 分钟泄漏上限。
 * 判死沿用自适应 missed-pong 窗口（≥15 s，按入站帧计）。
 */
export function peerPingStep(path: LivePeer, owned: boolean, rttMs: number): PeerPingStep {
  if (!owned) return 'skip';
  return notePeerPingTick(path, rttMs) === 'drop' ? 'drop' : 'ping';
}

/** 一次 ping 周期：有新 inbound 则清零 missed；否则累加，达自适应窗口则判死。 */
export function notePeerPingTick(live: LivePeer, rttMs: number): 'drop' | 'ping' {
  const lastFrameAt = live.session.lastFrameAt;
  if (lastFrameAt != null && lastFrameAt > live.lastInboundFrameAt) {
    live.lastInboundFrameAt = lastFrameAt;
    live.missedPongs = 0;
  } else live.missedPongs += 1;
  if (missedPongExceeded(live.missedPongs, rttMs)) return 'drop';
  return 'ping';
}

/** 挂上即发第一个 ping；之后每个槽先结算上一个 ping 是否答了（PathRtt），再发下一个。 */
export function armPeerPing(input: {
  live: LivePeer;
  intervalMs: number;
  schedule: (fn: () => void, ms: number) => { clear(): void };
  owned: () => boolean;
  rttMs: () => number;
  sendCtl: (msg: { t: 'ping'; sentAt: number }) => void;
  onDrop: () => void;
  onMissedSlot: () => void;
}): void {
  const { live } = input;
  live.pingTimer?.clear();
  live.missedPongs = 0;
  live.lastInboundFrameAt = live.session.lastFrameAt ?? live.lastInboundFrameAt;
  const sendPing = () => {
    live.pingSentAt = performance.now();
    const missed = live.rtt.beginSlot(live.pingSentAt);
    input.sendCtl({ t: 'ping', sentAt: live.pingSentAt });
    if (missed) input.onMissedSlot();
  };
  live.pingTimer = input.schedule(() => {
    const action = peerPingStep(live, input.owned(), input.rttMs());
    if (action === 'drop') input.onDrop();
    else if (action === 'ping') sendPing();
  }, input.intervalMs);
  sendPing();
}

export function shouldEmitPeerRtt(live: LivePeer, now: number): boolean {
  if (!rttChangedMaterially(live.lastEmittedRttMs, live.rttMs)) return false;
  if (live.lastEmittedRttMs != null && now - live.lastRttEmitAt < RTT_EVENT_MIN_INTERVAL_MS) {
    return false;
  }
  return true;
}
