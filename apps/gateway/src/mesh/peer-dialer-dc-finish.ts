import type { LinkSession } from '@vibeterm/shared/link';
import { noteDialDcFailure } from './peer-dialer-dc-gate';
import type { RegisterPath } from './peer-live-types';

/** 重掷拨号：本端已有打开的 DC 路径且能拨；应答侧只认更大的 nodeId，offerer 还要熔断放行。 */
export function dcRerollPermitted(input: {
  stopped: boolean;
  hasOpenDc: boolean;
  dcCapable: boolean;
  answer: boolean;
  selfLower: string;
  peerLower: string;
  breakerAllows: boolean;
}): boolean {
  if (input.stopped || !input.hasOpenDc || !input.dcCapable) return false;
  if (input.answer) return input.selfLower > input.peerLower;
  return input.selfLower < input.peerLower && input.breakerAllows;
}

export function noteDcDialFailure(input: {
  stopped: boolean;
  nodeId: string;
  err: unknown;
  connectP: Promise<{ pc: { close(): void } }> | null;
  attemptId: string;
  peerInitiated: boolean;
  reroll: boolean;
  dcBreaker: Parameters<typeof noteDialDcFailure>[0]['dcBreaker'];
}): string {
  return noteDialDcFailure({
    stopped: input.stopped,
    nodeId: input.nodeId,
    err: input.err,
    connectP: input.connectP,
    attemptId: input.attemptId,
    peerInitiated: input.peerInitiated,
    reroll: input.reroll,
    dcBreaker: input.dcBreaker,
  });
}

/** 建好的 DC 登记成路径：信令订阅与 DataChannelLink 一起交给路径；被拒就退订。 */
export function registerFinishedDc(input: {
  registerPath: RegisterPath;
  gen: number;
  unsub: (() => void) | null;
  result: { peerNodeId: string; epoch?: number; link: { readonly proven?: boolean } };
  attemptId: string;
  session: LinkSession;
  initiatedBy: string;
  remoteAddress: string | null;
}): LinkSession | null {
  const kept = input.registerPath({
    session: input.session,
    peerNodeId: input.result.peerNodeId,
    transport: 'dc',
    initiatedBy: input.initiatedBy,
    gen: input.gen,
    meta: {
      remoteAddress: input.remoteAddress,
      dcAttemptId: input.attemptId,
      rtcEpoch: input.result.epoch,
      unsubRtc: input.unsub,
      dcLink: input.result.link,
    },
  });
  if (kept !== input.session) input.unsub?.();
  return kept;
}
