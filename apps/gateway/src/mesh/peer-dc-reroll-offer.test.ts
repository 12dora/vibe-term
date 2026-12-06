import { describe, expect, test } from 'bun:test';
import { type OpenDcView, dropInboxMessage, rerollOfferIgnoreReason } from './peer-dc-reroll-offer';

function dcView(patch: Partial<OpenDcView> = {}): OpenDcView {
  return { rerollCapable: true, rtcEpoch: 5, ...patch };
}

describe('rerollOfferIgnoreReason', () => {
  test('没有打开的 DC 路径静默 skip；能力、epoch、inflight、角色、冷却分别给出 reason', () => {
    expect(
      rerollOfferIgnoreReason({
        dc: undefined,
        offerEpoch: 6,
        inflight: false,
        isAnswerer: true,
        answererAllows: true,
      })
    ).toBe('skip');
    expect(
      rerollOfferIgnoreReason({
        dc: dcView({ rtcEpoch: undefined }),
        offerEpoch: 6,
        inflight: false,
        isAnswerer: true,
        answererAllows: true,
      })
    ).toBeNull();
    expect(
      rerollOfferIgnoreReason({
        dc: dcView({ rerollCapable: false }),
        offerEpoch: 6,
        inflight: false,
        isAnswerer: true,
        answererAllows: true,
      })
    ).toBe('not-capable');
    expect(
      rerollOfferIgnoreReason({
        dc: dcView(),
        offerEpoch: 5,
        inflight: false,
        isAnswerer: true,
        answererAllows: true,
      })
    ).toBe('epoch');
    expect(
      rerollOfferIgnoreReason({
        dc: dcView(),
        offerEpoch: 6,
        inflight: true,
        isAnswerer: true,
        answererAllows: true,
      })
    ).toBe('inflight');
    expect(
      rerollOfferIgnoreReason({
        dc: dcView(),
        offerEpoch: 6,
        inflight: false,
        isAnswerer: false,
        answererAllows: true,
      })
    ).toBe('role');
    expect(
      rerollOfferIgnoreReason({
        dc: dcView(),
        offerEpoch: 6,
        inflight: false,
        isAnswerer: true,
        answererAllows: false,
      })
    ).toBe('cooldown');
    expect(
      rerollOfferIgnoreReason({
        dc: dcView(),
        offerEpoch: 6,
        inflight: false,
        isAnswerer: true,
        answererAllows: true,
      })
    ).toBeNull();
  });
});

describe('dropInboxMessage', () => {
  test('只丢掉指定消息，空了就删 key', () => {
    const inbox = new Map();
    const keep = { message: { sdp: 'keep' }, receivedAt: 1 };
    const drop = { message: { sdp: 'drop' }, receivedAt: 2 };
    inbox.set('p', [keep, drop]);
    dropInboxMessage(inbox, 'p', drop.message as never);
    expect(inbox.get('p')).toEqual([keep]);
    dropInboxMessage(inbox, 'p', keep.message as never);
    expect(inbox.has('p')).toBe(false);
  });
});
