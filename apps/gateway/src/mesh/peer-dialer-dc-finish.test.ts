import { describe, expect, test } from 'bun:test';
import type { LinkSession } from '@vibeterm/shared/link';
import { dcRerollPermitted, registerFinishedDc } from './peer-dialer-dc-finish';
import type { RegisterPathInput } from './peer-live-types';

function session(): LinkSession {
  return { closed: new Promise(() => {}) } as LinkSession;
}

const PEER = 'aa'.repeat(16);
const SELF = 'bb'.repeat(16);

describe('registerFinishedDc signalling subscription', () => {
  test('kept session holds the subscription', () => {
    const dc = session();
    let released = false;
    let seen: RegisterPathInput | null = null;
    const unsub = () => {
      released = true;
    };
    const link = { proven: false };
    const kept = registerFinishedDc({
      registerPath: (input) => {
        seen = input;
        return dc;
      },
      gen: 1,
      unsub,
      result: { peerNodeId: PEER, epoch: 7, link },
      attemptId: 'dc:1',
      session: dc,
      initiatedBy: SELF,
      remoteAddress: '203.0.113.5',
    });
    expect(kept).toBe(dc);
    expect(released).toBe(false);
    const input = seen as RegisterPathInput | null;
    expect(input?.transport).toBe('dc');
    expect(input?.meta?.unsubRtc).toBe(unsub);
    expect(input?.meta?.dcLink).toBe(link);
    expect(input?.meta?.rtcEpoch).toBe(7);
    expect(input?.meta?.dcAttemptId).toBe('dc:1');
    expect(input?.meta?.remoteAddress).toBe('203.0.113.5');
  });

  test('dropped session releases the subscription', () => {
    const dc = session();
    let released = false;
    const kept = registerFinishedDc({
      registerPath: () => null,
      gen: 1,
      unsub: () => {
        released = true;
      },
      result: { peerNodeId: PEER, link: {} },
      attemptId: 'dc:1',
      session: dc,
      initiatedBy: SELF,
      remoteAddress: null,
    });
    expect(kept).toBeNull();
    expect(released).toBe(true);
  });
});

describe('dcRerollPermitted', () => {
  const base = {
    stopped: false,
    hasOpenDc: true,
    dcCapable: true,
    answer: false,
    selfLower: 'aa',
    peerLower: 'bb',
    breakerAllows: true,
  };

  test('需要任一打开的 DC 路径（live 或 standby）', () => {
    expect(dcRerollPermitted(base)).toBe(true);
    expect(dcRerollPermitted({ ...base, hasOpenDc: false })).toBe(false);
    expect(dcRerollPermitted({ ...base, stopped: true })).toBe(false);
    expect(dcRerollPermitted({ ...base, dcCapable: false })).toBe(false);
  });

  test('offerer 要熔断放行；应答侧只认更大的 nodeId', () => {
    expect(dcRerollPermitted({ ...base, breakerAllows: false })).toBe(false);
    expect(dcRerollPermitted({ ...base, answer: true })).toBe(false);
    expect(
      dcRerollPermitted({ ...base, answer: true, selfLower: 'cc', breakerAllows: false })
    ).toBe(true);
  });
});
