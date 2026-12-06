import { bindPausedPeerDrop } from './node-pause';
import type { PeerManagerState } from './peer-manager-state';
import { peerIdsWithPaths } from './peer-paths';
import type { PeerServer } from './peer-server';

export type PeerLifecycleHost = {
  state: PeerManagerState;
  server: PeerServer | null;
  dialer: { syncLocalFingerprint: () => void };
  dcUpgrade: {
    startScan: (cb: () => void) => void;
    noteLiveDcHealth?: () => void;
    clearScan: () => void;
    dispose: () => void;
  };
  statusSync: { dispose: () => void };
  drain: { forceCloseRetiring: (nodeId: string, reason: string) => void };
  registry: { dropPeer: (nodeId: string, reason: string) => void; dispose?: () => void };
  maintainer?: { dispose: () => void };
  rtcWake: { dispose: () => void };
  selector: { dispose: () => void };
  rtcListeners: Map<string, Set<unknown>>;
  refreshAdvertisedStatus: () => void;
  notifyPeerEndpointsChanged: (nodeId?: string) => void;
};

export async function startPeerManager(host: PeerLifecycleHost): Promise<void> {
  await host.server?.start();
  host.dialer.syncLocalFingerprint();
  host.dcUpgrade.startScan(() => {
    host.dialer.syncLocalFingerprint();
    host.state.endpointBackoff.prune();
    host.refreshAdvertisedStatus();
    host.notifyPeerEndpointsChanged();
    host.dcUpgrade.noteLiveDcHealth?.();
  });
}

function dropAllPeers(host: PeerLifecycleHost): void {
  for (const nodeId of peerIdsWithPaths(host.state)) {
    host.registry.dropPeer(nodeId, 'stopped');
  }
  for (const nodeId of [...host.state.retiring.keys()]) {
    host.drain.forceCloseRetiring(nodeId, 'stopped');
  }
}

function resolveTransportWaiters(host: PeerLifecycleHost): void {
  for (const [nodeId, waiters] of host.state.transportWaiters) {
    for (const waiter of waiters) waiter.resolve(false);
    host.state.transportWaiters.delete(nodeId);
  }
}

export async function stopPeerManager(host: PeerLifecycleHost): Promise<void> {
  bindPausedPeerDrop(null);
  if (host.state.stopped) return;
  host.state.stopped = true;
  host.state.generation += 1;
  host.state.stopAbort.abort();
  host.dcUpgrade.clearScan();
  host.statusSync.dispose();
  host.server?.stop();
  dropAllPeers(host);
  host.rtcListeners.clear();
  host.state.rtcInbox.clear();
  resolveTransportWaiters(host);
  host.state.liveWaiters.clear();
  host.rtcWake.dispose();
  host.state.lostDirect.clear();
  host.dcUpgrade.dispose();
  host.selector.dispose();
  host.maintainer?.dispose();
  host.registry.dispose?.();
}
