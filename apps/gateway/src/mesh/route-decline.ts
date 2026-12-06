import type { LinkSession } from '@vibeterm/shared/link';
import { encodeJsonBytes } from './ctl';
import { quiet } from './peer-ws-race';
import { peerRtcSession } from './rtc/ice';
import { dcOfferDeclineCtl } from './rtc/rtc-offer-decline';
import { takeInstallRtcUnsub } from './session-binding';

/** mode=relay 拆直连时对端的冷却：对端据此不把随后的断开记成失败，也先不再拨 DC。 */
export const ROUTE_RELAY_RETRY_AFTER_MS = 60_000;

/** mode=relay 拆直连前先在这条 session 上发 link.route-close，再发 cooling decline。 */
export function signalRouteDecline(input: {
  selfId: string;
  peerId: string;
  session: LinkSession;
  epoch?: number;
}): void {
  const routeClose = encodeJsonBytes({
    t: 'link.route-close',
    reason: 'route-relay',
    retryAfterMs: ROUTE_RELAY_RETRY_AFTER_MS,
  });
  const decline = encodeJsonBytes(
    dcOfferDeclineCtl({
      rtcSession: peerRtcSession(input.selfId, input.peerId),
      to: input.peerId,
      reason: 'cooling',
      retryAfterMs: ROUTE_RELAY_RETRY_AFTER_MS,
      epoch: input.epoch,
    })
  );
  quiet(() => input.session.ctl.send(routeClose));
  quiet(() => input.session.ctl.send(decline));
}

/** 尚未登记成路径的直连 session 在 relay 模式下直接拒掉。 */
export function closeRouteSession(input: {
  selfId: string;
  peerId: string;
  session: LinkSession;
  reason: 'route-relay';
  epoch?: number;
}): void {
  takeInstallRtcUnsub(input.session)?.();
  signalRouteDecline(input);
  quiet(() => input.session.close(input.reason));
}
