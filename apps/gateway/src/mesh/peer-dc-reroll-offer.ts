import type { RtcSignalMessage } from './mesh-deps';
import type { RtcSignalInboxEntry } from './peer-rtc-wake';
import { peerRtcSession } from './rtc/ice';
import { rtcLog } from './rtc/rtc-log';
import { dcOfferDeclineCtl } from './rtc/rtc-offer-decline';

export type RerollOfferIgnoreReason =
  | 'epoch'
  | 'inflight'
  | 'budget'
  | 'not-capable'
  | 'inbox-full'
  | 'role'
  | 'cooldown';

/** 对端全部打开的 DC 路径合起来的视图：最高 epoch，任一报过 reroll 能力即认。 */
export type OpenDcView = { rerollCapable: boolean; rtcEpoch?: number };

export type RerollOfferIgnoreInput = {
  dc: OpenDcView | undefined;
  offerEpoch: number | undefined;
  inflight: boolean;
  isAnswerer: boolean;
  /** 应答侧限速 / disabled 是否放行；回应本端 reroll-request 的绕过已经算在里面（disabled 不绕过）。 */
  answererAllows: boolean;
};

/**
 * 已有打开的 DC 路径（live 或 standby）时的新 offer 才需要拦截。其它信令交回常规投递（`skip`）。
 * `budget` 留给日志口径；接对端 offer 不再用它做门闩。
 */
export function rerollOfferIgnoreReason(
  input: RerollOfferIgnoreInput
): RerollOfferIgnoreReason | 'skip' | null {
  const { dc } = input;
  if (!dc) return 'skip';
  if (!dc.rerollCapable) return 'not-capable';
  if (
    dc.rtcEpoch !== undefined &&
    input.offerEpoch !== undefined &&
    input.offerEpoch <= dc.rtcEpoch
  ) {
    return 'epoch';
  }
  if (input.inflight) return 'inflight';
  if (!input.isAnswerer) return 'role';
  if (!input.answererAllows) return 'cooldown';
  return null;
}

export function sendRerollDecline(
  send: ((peerNodeId: string, msg: RtcSignalMessage) => void) | undefined,
  selfId: string,
  nodeId: string,
  msg: RtcSignalMessage,
  epoch: number | undefined
): void {
  if (!send) return;
  const ctl = dcOfferDeclineCtl({
    rtcSession: msg.rtcSession || peerRtcSession(selfId, nodeId),
    to: nodeId,
    reason: 'cooling',
    retryAfterMs: 30_000,
    epoch,
  });
  send(nodeId, {
    rtcSession: ctl.rtcSession,
    from: 'node',
    to: ctl.to,
    sdp: ctl.sdp,
    candidate: null,
  });
}

export function consumeIgnoredRerollOffer(
  input: RerollOfferIgnoreInput & {
    send: ((peerNodeId: string, msg: RtcSignalMessage) => void) | undefined;
    selfId: string;
    nodeId: string;
    msg: RtcSignalMessage;
  }
): 'skip' | 'declined' | 'take' {
  const reason = rerollOfferIgnoreReason(input);
  if (reason === 'skip') return 'skip';
  if (!reason) return 'take';
  sendRerollDecline(input.send, input.selfId, input.nodeId, input.msg, input.offerEpoch);
  rtcLog('reroll_offer_ignored', { peer: input.nodeId.slice(0, 8), reason });
  return 'declined';
}

export function dropInboxMessage(
  inbox: Map<string, RtcSignalInboxEntry[]>,
  nodeId: string,
  msg: RtcSignalMessage
): void {
  const rows = inbox.get(nodeId);
  if (!rows) return;
  const next = rows.filter((row) => row.message !== msg);
  if (next.length === 0) inbox.delete(nodeId);
  else inbox.set(nodeId, next);
}
