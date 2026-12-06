import { warnLine } from './mesh-log';
import { MULTI_PATH_CAP } from './path-policy';
import {
  DC_STABLE_HOLD_CAP,
  notePeerDcStableHold,
  shouldFinishReplacedRetire,
} from './peer-dc-proof';
import {
  PEER_RETIRE_MAX_MS,
  PEER_RETIRE_MIN_MS,
  PEER_RETIRE_QUIET_MS,
  PEER_RETIRE_STREAM_LEAK_MS,
  type PeerManagerState,
} from './peer-manager-state';
import { detachOpenPath, hasOpenDcPath, peerMultiPathCapable } from './peer-paths';
import { type LivePeer, isDrainRetireReason } from './peer-reconnect-wake';
import { quiet } from './peer-ws-race';
import { setSessionRole } from './session-binding';

export type PeerLinkDrainDeps = {
  sendPeerCtl: (live: LivePeer, msg: Record<string, unknown>) => void;
  /** link.hello 里本端要报的额外能力位（reroll：对端认 DC 重掷 offer）。 */
  extraHelloCaps: () => string[];
  /** 对端 link.hello 的能力位。 */
  noteHelloCaps: (live: LivePeer, caps: readonly unknown[]) => void;
  /** 入站 `link.reroll-request`：offerer 校验后起重掷拨号。 */
  onRerollRequest: (live: LivePeer, msg: Record<string, unknown>) => void;
  /** 路径退出 live / standby 后重新选路；`lost` 是刚摘下的 live。 */
  evaluate: (nodeId: string, lost?: LivePeer) => void;
  /** standby 退出：等待者与链路信息（是否还有打开的 DC）同步。`hadOpenDc` 是退出前的值。 */
  pathsChanged: (nodeId: string, hadOpenDc: boolean) => void;
};

/**
 * 退役路径的生命周期（retiring：排空在途流后关闭）与 quiesce 握手。
 * 任一端退役一条路径都会发 link.quiesce；收到的一端同样把这条路径标为退役并改选，再排空。
 */
export class PeerLinkDrain {
  private readonly state: PeerManagerState;
  private readonly deps: PeerLinkDrainDeps;

  constructor(state: PeerManagerState, deps: PeerLinkDrainDeps) {
    this.state = state;
    this.deps = deps;
  }

  retirePeer(prev: LivePeer, reason: string): void {
    const hadOpenDc = hasOpenDcPath(this.state, prev.peerNodeId);
    const role = detachOpenPath(this.state, prev);
    if (prev.transport !== 'dc') {
      prev.pingTimer?.clear();
      prev.pingTimer = null;
    }
    // 排空中的 DC 不再需要 trickle ICE；留着监听会吞掉对端新 DC 的 offer / 候选。
    prev.unsubRtc?.();
    prev.unsubRtc = null;
    if (prev.finishRetired) {
      this.finishRetire(prev, reason);
      return;
    }
    prev.retiring = true;
    prev.role = 'retiring';
    setSessionRole(prev.session, 'retiring');
    prev.retireReason = reason;
    prev.retiredAt = this.state.scheduler.now();
    prev.zeroStreamsSince = prev.streams === 0 ? prev.retiredAt : 0;
    let set = this.state.retiring.get(prev.peerNodeId);
    if (!set) {
      set = new Set();
      this.state.retiring.set(prev.peerNodeId, set);
    }
    set.add(prev);
    this.restartQuiesce(prev);
    this.armRetireTimer(prev, reason);
    this.maybeFinishRetire(prev, reason);
    if (role === 'live') this.deps.evaluate(prev.peerNodeId, prev);
    else if (role === 'standby') this.deps.pathsChanged(prev.peerNodeId, hadOpenDc);
  }

  private nextRetireDelayMs(live: LivePeer): number {
    const now = this.state.scheduler.now();
    if (live.streams > 0) {
      if (isDrainRetireReason(live.retireReason)) {
        return Math.max(1, live.retiredAt + PEER_RETIRE_MAX_MS - now);
      }
      const leakDue = live.retiredAt + PEER_RETIRE_STREAM_LEAK_MS;
      return Math.max(1, Math.min(PEER_RETIRE_QUIET_MS, leakDue - now));
    }
    let due = live.retiredAt + PEER_RETIRE_MAX_MS;
    if (live.zeroStreamsSince > 0) {
      due = Math.min(
        due,
        Math.max(live.retiredAt + PEER_RETIRE_MIN_MS, live.zeroStreamsSince + PEER_RETIRE_QUIET_MS)
      );
    }
    return Math.max(1, due - now);
  }

  armRetireTimer(live: LivePeer, reason = live.retireReason): void {
    live.retireTimer?.clear();
    live.retireTimer = null;
    if (!live.retiring || live.finishRetired) return;
    live.retireTimer = this.state.scheduler.interval(() => {
      this.maybeFinishRetire(live, reason);
    }, this.nextRetireDelayMs(live));
  }

  maybeFinishRetire(live: LivePeer, reason = live.retireReason): void {
    if (!live.retiring || live.finishRetired) return;
    const now = this.state.scheduler.now();
    const elapsed = now - live.retiredAt;
    // 心跳失活/闲置退役的连接已经不再收发心跳，在途流不能无限期挂着，硬截止先于流数判断。
    if (isDrainRetireReason(live.retireReason) && elapsed >= PEER_RETIRE_MAX_MS) {
      this.finishRetire(live, reason);
      return;
    }
    // make-before-break：replaced 等有内层流时保持旧 session，按 QUIET 轮询；30 min 泄漏上限才强制 retired。
    if (live.streams > 0) {
      // 严格大于 30 min：与 DC idle（恰好 30 min 时 promote retiring relay）错开同一时刻。
      if (elapsed > PEER_RETIRE_STREAM_LEAK_MS) {
        warnLine(
          '[mesh]',
          `retire leak-guard peer=${live.peerNodeId} streams=${live.streams} elapsed_ms=${elapsed}`
        );
        this.finishRetire(live, 'retired');
      }
      return;
    }
    const quietFor = live.zeroStreamsSince > 0 ? now - live.zeroStreamsSince : 0;
    if (shouldFinishReplacedRetire(live, elapsed, quietFor)) {
      this.finishRetire(live, reason);
    }
  }

  finishRetire(live: LivePeer, reason = live.retireReason): void {
    if (live.finishRetired) {
      quiet(() => live.session.close(reason));
      return;
    }
    live.finishRetired = true;
    live.retiring = false;
    live.retireTimer?.clear();
    live.retireTimer = null;
    if (live.unsubRtc) {
      live.unsubRtc();
      live.unsubRtc = null;
    }
    const set = this.state.retiring.get(live.peerNodeId);
    if (set) {
      set.delete(live);
      if (set.size === 0) this.state.retiring.delete(live.peerNodeId);
    }
    live.pingTimer?.clear();
    live.pingTimer = null;
    // 仍有内层流时不要用 replaced 关 relay：hub pump 会 abortBoth。
    const closeReason = live.streams > 0 && reason === 'replaced' ? 'retired' : reason;
    quiet(() => live.session.close(closeReason));
  }

  forceCloseRetiring(nodeId: string, reason: string): void {
    const set = this.state.retiring.get(nodeId);
    if (!set) return;
    this.state.retiring.delete(nodeId);
    for (const live of set) {
      live.retiring = false;
      this.finishRetire(live, reason);
    }
  }

  restartQuiesce(live: LivePeer): void {
    live.gotQuiesceAck = false;
    live.gotPeerQuiesce = false;
    this.deps.sendPeerCtl(live, { t: 'link.quiesce' });
  }

  sendLinkHello(live: LivePeer): void {
    if (live.helloSent) return;
    live.helloSent = true;
    this.deps.sendPeerCtl(live, {
      t: 'link.hello',
      caps: ['quiesce', DC_STABLE_HOLD_CAP, MULTI_PATH_CAP, ...this.deps.extraHelloCaps()],
    });
  }

  /** `link.*` 控制消息的统一入口：quiesce 能力协商、退役握手与重掷预告。 */
  handleLinkCtl(live: LivePeer, t: string, msg: Record<string, unknown>): void {
    if (t === 'link.hello') {
      const caps = Array.isArray(msg.caps) ? msg.caps : [];
      const wasMultiPath = peerMultiPathCapable(this.state, live.peerNodeId);
      this.deps.noteHelloCaps(live, caps);
      if (caps.includes(DC_STABLE_HOLD_CAP)) notePeerDcStableHold(live.peerNodeId);
      if (caps.includes(MULTI_PATH_CAP)) live.multiPathCapable = true;
      if (caps.includes('quiesce')) this.markQuiesceCapable(live);
      this.sendLinkHello(live);
      // 对端刚报 multi-path：未测量 live 的初选（A16）此前被跳过，现在就重选，不等下一个 pong。
      if (!wasMultiPath && caps.includes(MULTI_PATH_CAP)) this.deps.evaluate(live.peerNodeId);
      return;
    }
    if (t === 'link.reroll-request') {
      this.deps.onRerollRequest(live, msg);
      return;
    }
    this.handleQuiesceCtl(live, t);
  }

  private handleQuiesceCtl(live: LivePeer, t: string): void {
    if (t === 'link.quiesce.probe') {
      this.markQuiesceCapable(live);
      this.deps.sendPeerCtl(live, { t: 'link.quiesce.probe.ack' });
      return;
    }
    if (t === 'link.quiesce.probe.ack') {
      this.markQuiesceCapable(live);
      return;
    }
    if (t !== 'link.quiesce' && t !== 'link.quiesce.ack') return;
    if (t === 'link.quiesce') {
      if (!live.retiring && !live.finishRetired) this.retirePeer(live, 'replaced');
      live.gotPeerQuiesce = true;
      this.deps.sendPeerCtl(live, { t: 'link.quiesce.ack' });
    } else live.gotQuiesceAck = true;
    this.markQuiesceCapable(live);
    if (live.retiring) this.maybeFinishRetire(live);
  }

  markQuiesceCapable(live: LivePeer): void {
    live.quiesceCapable = true;
  }
}
