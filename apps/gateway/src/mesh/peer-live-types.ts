import type { LinkSession } from '@vibeterm/shared/link';
import type { NodeSessionStore } from '../auth/node-session-store';
import type { WebSocketServer } from '../ws';
import type { LivePeer } from './peer-reconnect-wake';
import type { IncomingWakeGate } from './peer-rtc-wake';
import type { RelayDialBreaker, RelayDialBreakerSnapshot } from './relay-dial-breaker';
import type { RtcDialBreaker, RtcDialBreakerSnapshot } from './rtc/rtc-dial-breaker';
import type { InstallMeta } from './session-binding';
import type { DispatchHttp, PeerReach, PeerTransportKind } from './types';
import type { GatewaySessionClose } from './ws-stream-target';

/** 每条新 session（拨出、入站、前台、后台）登记成路径的唯一入口。 */
export type RegisterPathInput = {
  session: LinkSession;
  peerNodeId: string;
  transport: PeerTransportKind;
  initiatedBy: string;
  gen: number;
  meta?: InstallMeta;
};

export type RegisterPath = (input: RegisterPathInput) => LinkSession | null;

export type PeerLiveRegistryDeps = {
  dcBreaker: RtcDialBreaker;
  relayBreaker?: RelayDialBreaker;
  sendPeerCtl: (live: LivePeer, msg: Record<string, unknown>) => void;
  handlePeerCtl: (live: LivePeer, bytes: Uint8Array) => void;
  sendPeerStatus: (live: LivePeer) => void;
  sendLinkHello: (live: LivePeer) => void;
  restartQuiesce: (live: LivePeer) => void;
  clearDirectFailure: (nodeId: string) => void;
  retirePeer: (prev: LivePeer, reason: string) => void;
  finishRetire: (live: LivePeer, reason?: string) => void;
  armRetireTimer: (live: LivePeer, reason?: string) => void;
  maybeFinishRetire: (live: LivePeer, reason?: string) => void;
  nextDcAttemptId: () => string;
  armDcUpgradeRetry: (nodeId: string) => void;
  cancelDcUpgradeRetry: (nodeId: string) => void;
  ensureIncomingWakeGate: (nodeId: string) => IncomingWakeGate;
  notifyTransport: (nodeId: string) => void;
  notifyLive: (nodeId: string, session: LinkSession) => void;
  /** 选路：每个 pong、路径开 / 关 / 失健康后调用；`lost` 是刚摘下的 live。 */
  evaluate: (nodeId: string, lost?: LivePeer) => void;
  /** mode=relay 时直连 session 不登记。 */
  allowsDirect: () => boolean;
  /** 路径评分更新：重掷按同传输最佳评分判定。 */
  onPathScore: (path: LivePeer) => void;
  /** 对端全部路径拆光（空闲 / 撤销 / 停机）：清掉选路与补路径的每对端状态。 */
  forgetPeer?: (nodeId: string) => void;
  /** 选路换了 live：把旧 live 上可续传的长流迁过去（A15）。 */
  onLiveSwitched?: (peerId: string, prev: LivePeer, next: LivePeer) => void;
};

export type PeerLiveRegistryOptions = {
  idleMs: number;
  maxConcurrentStreams: number;
  sessionStore?: NodeSessionStore;
  dispatchHttp: () => DispatchHttp | undefined;
  wsServer?: WebSocketServer;
  onGatewaySession:
    | ((
        session: import('../ws/gateway-session').GatewaySession,
        auth: { sid: string; uid: string; via: string; cid?: string }
      ) => boolean | undefined)
    | null;
  onGatewaySessionClose:
    | ((
        session: import('../ws/gateway-session').GatewaySession,
        close?: GatewaySessionClose
      ) => void)
    | null;
  onLinkInfo:
    | ((info: {
        nodeId: string;
        reach: PeerReach;
        transport: PeerTransportKind | null;
        rttMs: number | null;
        hasOpenDc?: boolean;
        dcBreaker?: RtcDialBreakerSnapshot;
        relayBreaker?: RelayDialBreakerSnapshot;
      }) => void)
    | null;
  deps: PeerLiveRegistryDeps;
};
