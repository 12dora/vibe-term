import { describe, expect, test } from 'bun:test';
import type { RtcSignalMessage } from './mesh-deps';
import { declineIncomingWake } from './peer-wake-decline';
import { createGatewayRtcDialBreaker } from './rtc/rtc-dial-breaker';
import { readDcOfferDeclineDetail } from './rtc/rtc-offer-decline';

const SELF = 'aa'.repeat(16);
const PEER = 'bb'.repeat(16);

function wake(): RtcSignalMessage {
  return { rtcSession: '', from: 'node', to: SELF, sdp: null, candidate: null };
}

describe('declineIncomingWake during DC promote backoff', () => {
  test('熔断放行但晋升退避中：回 cooling，retryAfterMs 为剩余退避', () => {
    const sent: RtcSignalMessage[] = [];
    const refused = declineIncomingWake({
      breaker: createGatewayRtcDialBreaker({ now: () => 1_000 }),
      selfId: SELF,
      fromNodeId: PEER,
      msg: wake(),
      send: (msg) => sent.push(msg),
      promoteCoolingMs: 90_000,
    });
    expect(refused).toBe(true);
    const detail = readDcOfferDeclineDetail(sent[0]?.sdp);
    expect(detail?.reason).toBe('cooling');
    expect(detail?.retryAfterMs).toBe(90_000);
    expect(detail?.promote).toBe(true);
  });

  test('不在退避且熔断放行：不拒绝', () => {
    const sent: RtcSignalMessage[] = [];
    const refused = declineIncomingWake({
      breaker: createGatewayRtcDialBreaker({ now: () => 1_000 }),
      selfId: SELF,
      fromNodeId: PEER,
      msg: wake(),
      send: (msg) => sent.push(msg),
      promoteCoolingMs: 0,
    });
    expect(refused).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
