import type { WebSocketTransportInput } from '@vibeterm/shared/link';
import type { RankableIfaceAddr } from './address-class';
import type { RegisterPath } from './peer-live-types';
import type { PeerLinkFactory } from './peer-manager-types';
import type { DirectDialLimiter } from './peer-ws-race';
import type { RtcPeerManager } from './rtc';
import type { RtcSignaling } from './rtc/ice';
import type { RtcDialBreaker } from './rtc/rtc-dial-breaker';

export type PeerDialerDeps = {
  dcBreaker: RtcDialBreaker;
  registerPath: RegisterPath;
  requireTrusted: (nodeId: string) => void;
  getLink: (nodeId: string) => Promise<unknown>;
  /** 补一条 DC 路径（ensurePaths 只补 DC，跳过活跃门）。 */
  ensureDc: (nodeId: string) => void;
  hasOpenDc: (nodeId: string) => boolean;
  hasOpenTransport: (nodeId: string, transport: 'dc' | 'ws-secure' | 'relay') => boolean;
  nextDcAttemptId: () => string;
  signalingFor: (peerNodeId: string) => RtcSignaling;
  dispatchRtcWake: (peerNodeId: string, opts?: { gated?: boolean }) => void;
  releaseRtcWakeAttempt: (peerNodeId: string) => void;
  onLocalFingerprintChanged: () => void;
  onPeerEndpointChanged: (nodeId: string) => void;
  listenPort: () => number | undefined;
  allowsOutboundDirect?: (nodeId: string) => boolean;
  allowsInboundDirect?: () => boolean;
};

export type PeerDialerOptions = {
  rtc: RtcPeerManager | null;
  linkFactory: PeerLinkFactory | null;
  wsFactory: (url: string) => WebSocketTransportInput | Promise<WebSocketTransportInput>;
  connectTimeoutMs: number;
  dialLimiter: DirectDialLimiter;
  interfacesFn: () => Record<string, RankableIfaceAddr[] | undefined>;
  refreshLocalInterfaces: (() => Record<string, RankableIfaceAddr[] | undefined>) | null;
  deps: PeerDialerDeps;
};
