import type { LinkSession, LinkStream, ServerSocketAdapter } from '@vibeterm/shared/link';
import { formatSafeErrorLog } from '../auth/cookies';
import { stamp } from './mesh-log';
import type { RegisterPath } from './peer-live-types';
import { type PeerManagerState, peerStale } from './peer-manager-state';
import { handshakeRelay, handshakeWsDirect } from './peer-protocol';
import { quiet } from './peer-ws-race';

export type AcceptDeps = {
  state: PeerManagerState;
  registerPath: RegisterPath;
  rememberKeys: (session: LinkSession, sendKey?: Uint8Array, recvKey?: Uint8Array) => void;
};

/** 入站 ws-secure：握手成功即通知 `handshakeDone`（释放未认证名额），登记为路径，对端为发起方。 */
export async function acceptDirectSession(
  deps: AcceptDeps,
  socket: ServerSocketAdapter,
  remoteAddress: string | null,
  handshakeDone?: () => void
): Promise<void> {
  const { state } = deps;
  const gen = state.generation;
  try {
    const result = await handshakeWsDirect({
      socket,
      role: 'acceptor',
      identity: state.identity,
      userStore: state.userStore,
    });
    handshakeDone?.();
    if (peerStale(state, gen)) {
      quiet(() => result.session.close('stopped'));
      return;
    }
    deps.rememberKeys(result.session, result.sendKey, result.recvKey);
    deps.registerPath({
      session: result.session,
      peerNodeId: result.peerNodeId,
      transport: 'ws-secure',
      initiatedBy: result.peerNodeId,
      gen,
      meta: { remoteAddress },
    });
  } catch {
    quiet(() => socket.close(1000, 'handshake-failed'));
  }
}

/** 入站 relay 流：握手成功后登记为 relay 路径，经过的中继随路径保存。 */
export async function acceptRelaySession(
  deps: AcceptDeps,
  stream: LinkStream,
  from: string,
  viaRelay?: string
): Promise<void> {
  const { state } = deps;
  const gen = state.generation;
  try {
    const result = await handshakeRelay({
      stream,
      role: 'acceptor',
      identity: state.identity,
      userStore: state.userStore,
    });
    if (peerStale(state, gen)) {
      quiet(() => result.session.close('stopped'));
      return;
    }
    deps.rememberKeys(result.session, result.sendKey, result.recvKey);
    deps.registerPath({
      session: result.session,
      peerNodeId: result.peerNodeId,
      transport: 'relay',
      initiatedBy: from || result.peerNodeId,
      gen,
      meta: viaRelay ? { viaRelay } : {},
    });
  } catch (err) {
    console.warn(stamp(`[mesh][relay] accept failed node=${from} ${formatSafeErrorLog(err)}`));
    quiet(() => stream.reset('handshake-failed'));
  }
}
