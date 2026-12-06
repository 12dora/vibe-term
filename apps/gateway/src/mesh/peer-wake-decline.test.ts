import { describe, expect, test } from 'bun:test';
import type { RtcSignalMessage } from './mesh-deps';
import { declineIncomingWake } from './peer-wake-decline';
import { createGatewayRtcDialBreaker } from './rtc/rtc-dial-breaker';

const SELF = 'aa'.repeat(16);
const PEER = 'bb'.repeat(16);

function wake(): RtcSignalMessage {
  return { rtcSession: '', from: 'node', to: SELF, sdp: null, candidate: null };
}

describe('declineIncomingWake during DC promote backoff', () => {
  test('不在退避且熔断放行：不拒绝', () => {
    const sent: RtcSignalMessage[] = [];
    const refused = declineIncomingWake({
      breaker: createGatewayRtcDialBreaker({ now: () => 1_000 }),
      selfId: SELF,
      fromNodeId: PEER,
      msg: wake(),
      send: (msg) => sent.push(msg),
    });
    expect(refused).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
