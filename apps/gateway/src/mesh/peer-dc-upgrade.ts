import { compareSemver } from '@vibeterm/shared';
import type { LinkSession } from '@vibeterm/shared/link';
import { attachPermanentHoldClear } from './peer-dc-upgrade-gate';
import { RelayPresenceGap } from './peer-reconnect-wake';
import {
  type DcRearmSource,
  type RtcDialBreaker,
  createGatewayRtcDialBreaker,
} from './rtc/rtc-dial-breaker';
import { forceProbeJitterMs } from './rtc/rtc-force-probe';
import type { MeshScheduler, PeerTransportKind } from './types';

/** 补路径扫描周期：ensurePaths、端点 / 指纹同步、DC 熔断健康续期共用。 */
export const PEER_UPGRADE_SCAN_MS = 15_000;
export const PEER_DC_UPGRADE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;
export const PEER_DC_UPGRADE_RETRY_TAIL_MS = 120_000;
export {
  PEER_MAX_ENDPOINT_LENGTH,
  PEER_MAX_ENDPOINTS,
  parseEndpoints,
  sanitizeEndpoints,
} from './peer-endpoint-parse';

export type DcUpgradeRetry = {
  attempt: number;
  abort: AbortController | null;
};

export type DcUpgradeLivePeer = {
  retiring: boolean;
  transport: PeerTransportKind;
  peerNodeId: string;
  quiesceCapable: boolean;
  session: LinkSession;
  dcAttemptId: string | null;
  linkSinceAt?: number;
};

export type DcUpgradePorts = {
  scheduler: MeshScheduler;
  live: () => Map<string, DcUpgradeLivePeer>;
  /** 对端全部打开的 DC 路径（live 或 standby）。 */
  dcPaths: (nodeId?: string) => DcUpgradeLivePeer[];
  /** 补一条 DC 路径（ensurePaths 只补 DC）；force 跳过活跃 / 局域网级门。 */
  ensureDc: (nodeId: string, force: boolean) => void;
  /** 模式是否允许本端主动拨直连（relay 模式为 false）。 */
  outboundDirectAllowed?: (nodeId: string) => boolean;
  /** 该对端在途的 DC 拨号。 */
  dcInflight: (nodeId: string) => Promise<unknown> | undefined;
  shouldTryDc: (nodeId: string) => boolean;
  dcCapable: (nodeId: string) => boolean;
  emitLinkInfo: (live: DcUpgradeLivePeer) => void;
  log: (event: string, fields?: Record<string, unknown>) => void;
  stopped: () => boolean;
  stopSignal: () => AbortSignal;
  lostDirect: () => Set<string>;
  clearUnstableStreak?: (nodeId?: string) => void;
  peerCapability?: (nodeId: string) => { version: string | null; directCapable: boolean } | null;
  dcProven?: (path: DcUpgradeLivePeer) => boolean;
};

/**
 * DC 拨号保护：熔断（含 rearm 来源）、DC 掉线后的重试节奏、熔断冷却到期探测、健康续期。
 * 拨不拨由 ensurePaths 决定，这里只在「该再试 DC 了」时请它补 DC 路径。
 */
export class DcUpgradeCoordinator {
  readonly dcUpgradeRetry = new Map<string, DcUpgradeRetry>();
  readonly dcBreaker: RtcDialBreaker;
  dcAttemptSeq = 0;
  upgradeScan: { clear: () => void } | null = null;
  private readonly presenceGap = new RelayPresenceGap();
  private readonly ports: DcUpgradePorts;
  private readonly capSnap = new Map<
    string,
    { version: string | null; directCapable: boolean; at: number }
  >();

  constructor(ports: DcUpgradePorts) {
    this.ports = ports;
    this.dcBreaker = attachPermanentHoldClear(
      createGatewayRtcDialBreaker({
        now: () => this.ports.scheduler.now(),
      }),
      () => this.ports.scheduler.now()
    );
  }

  startScan(tick: () => void): void {
    this.upgradeScan?.clear();
    this.upgradeScan = this.ports.scheduler.interval(tick, PEER_UPGRADE_SCAN_MS);
  }

  onLocalFingerprintChanged(): void {
    this.ports.clearUnstableStreak?.();
    this.upgradeClearedSoft();
    this.rearmAllDisabled('local-fingerprint');
  }

  onPeerEndpointChanged(nodeId: string): void {
    this.ports.clearUnstableStreak?.(nodeId);
    this.rearmDisabled(nodeId, 'peer-endpoint');
  }

  onUplinkSwitched(): void {
    this.ports.clearUnstableStreak?.();
    this.upgradeClearedSoft();
    this.decayEscalated('uplink-url-changed');
  }

  onIceConfigChanged(): void {
    this.decayEscalated('ice-config');
  }

  onPeerCapabilitiesChanged(nodeId: string): void {
    const next = this.ports.peerCapability?.(nodeId);
    const now = this.ports.scheduler.now();
    const prev = this.capSnap.get(nodeId);
    if (!next || !prev) {
      if (next) this.capSnap.set(nodeId, { ...next, at: now });
      this.ports.clearUnstableStreak?.(nodeId);
      this.rearmDisabled(nodeId, 'peer-capabilities');
      return;
    }
    const versionUp = capabilityVersionIncreased(prev.version, next.version);
    const capableEdge = !prev.directCapable && next.directCapable;
    if (!versionUp && !capableEdge) {
      this.capSnap.set(nodeId, { ...next, at: prev.at });
      return;
    }
    if (now - prev.at < CAPABILITY_REARM_DEBOUNCE_MS) return;
    this.capSnap.set(nodeId, { ...next, at: now });
    this.ports.clearUnstableStreak?.(nodeId);
    this.rearmDisabled(nodeId, 'peer-capabilities');
  }

  noteRelayPresence(nodeId: string, online: boolean): boolean {
    const event = this.presenceGap.observe(nodeId, online, this.ports.scheduler.now());
    if (event !== 'returned') return false;
    return this.rearmDisabled(nodeId, 'presence-return');
  }

  retryDcUpgrade(nodeId: string): void {
    this.ports.clearUnstableStreak?.(nodeId);
    this.dcBreaker.forceProbe(nodeId);
    this.cancelDcUpgradeRetry(nodeId);
    this.ports.ensureDc(nodeId, true);
  }

  rearmDisabled(nodeId: string, source: DcRearmSource): boolean {
    if (!this.dcBreaker.rearmDisabled(nodeId, source)) return false;
    this.cancelDcUpgradeRetry(nodeId);
    this.ports.ensureDc(nodeId, false);
    return true;
  }

  rearmAllDisabled(source: DcRearmSource): void {
    for (const nodeId of this.dcBreaker.disabledPeers()) {
      this.rearmDisabled(nodeId, source);
    }
  }

  clearScan(): void {
    this.upgradeScan?.clear();
    this.upgradeScan = null;
  }

  dispose(): void {
    this.clearScan();
    for (const nodeId of [...this.dcUpgradeRetry.keys()]) this.cancelDcUpgradeRetry(nodeId);
    this.presenceGap.reset();
    this.capSnap.clear();
    this.dcBreaker.reset();
  }

  cancelDcUpgradeRetry(nodeId: string): void {
    const rec = this.dcUpgradeRetry.get(nodeId);
    if (!rec) return;
    rec.abort?.abort();
    rec.abort = null;
    this.dcUpgradeRetry.delete(nodeId);
  }

  nextDcAttemptId(): string {
    this.dcAttemptSeq += 1;
    return `dc:${this.dcAttemptSeq}`;
  }

  /** 任一 DC 路径（live 或 standby）活过 healthy 窗口就续熔断健康。 */
  noteLiveDcHealth(): void {
    const now = this.ports.scheduler.now();
    for (const path of this.ports.dcPaths()) {
      if (path.retiring || path.linkSinceAt == null) continue;
      const proven = this.ports.dcProven?.(path) === true;
      const ageMs = now - path.linkSinceAt;
      if (!this.dcBreaker.noteHealthy(path.peerNodeId, now, { ageMs, proven })) continue;
      this.ports.clearUnstableStreak?.(path.peerNodeId);
      const live = this.ports.live().get(path.peerNodeId);
      if (live) this.ports.emitLinkInfo(live);
    }
  }

  dcUpgradeRetryDelayMs(attempt: number): number {
    return attempt < PEER_DC_UPGRADE_RETRY_DELAYS_MS.length
      ? PEER_DC_UPGRADE_RETRY_DELAYS_MS[attempt]
      : PEER_DC_UPGRADE_RETRY_TAIL_MS;
  }

  /** DC 路径全掉了且对端还连着：按 5/15/30/60/120 s 节奏请 ensurePaths 补 DC。 */
  armDcUpgradeRetry(nodeId: string): void {
    if (this.dcBreaker.isDisabled(nodeId)) {
      this.scheduleDisabledProbe(nodeId);
      return;
    }
    if (!this.peerNeedsDc(nodeId)) return;
    const decision = this.dcBreaker.shouldTry(nodeId);
    if (!decision.allow) {
      this.scheduleDcBreakerProbe(nodeId, decision.until);
      return;
    }
    const rec = this.retryRecord(nodeId);
    if (rec.abort) return;
    const inMs = this.dcUpgradeRetryDelayMs(rec.attempt);
    const attempt = rec.attempt + 1;
    this.ports.log('upgrade retry', { peer: nodeId, attempt, in_ms: inMs });
    this.sleepThen(rec, inMs, () => {
      rec.attempt = attempt;
      if (!this.peerNeedsDc(nodeId)) return;
      if (!this.ports.shouldTryDc(nodeId)) {
        this.armDcUpgradeRetry(nodeId);
        return;
      }
      this.followUpgradeRetry(nodeId);
    });
  }

  scheduleDcBreakerProbe(nodeId: string, until: number | null): void {
    if (!this.peerNeedsDc(nodeId)) return;
    const rec = this.retryRecord(nodeId);
    if (rec.abort) return;
    const inMs = Math.max(0, (until ?? this.ports.scheduler.now()) - this.ports.scheduler.now());
    this.ports.log('upgrade retry', {
      peer: nodeId,
      attempt: rec.attempt + 1,
      in_ms: inMs,
      cause: this.dcBreaker.isDisabled(nodeId) ? 'breaker_disabled' : 'breaker_cooling',
    });
    this.sleepThen(rec, inMs, () => this.onBreakerProbeFired(nodeId));
  }

  private retryRecord(nodeId: string): DcUpgradeRetry {
    let rec = this.dcUpgradeRetry.get(nodeId);
    if (!rec) {
      rec = { attempt: 0, abort: null };
      this.dcUpgradeRetry.set(nodeId, rec);
    }
    return rec;
  }

  private sleepThen(rec: DcUpgradeRetry, inMs: number, fire: () => void): void {
    const abort = new AbortController();
    rec.abort = abort;
    const onStop = () => abort.abort();
    this.ports.stopSignal().addEventListener('abort', onStop, { once: true });
    const settle = () => {
      this.ports.stopSignal().removeEventListener('abort', onStop);
      if (rec.abort === abort) rec.abort = null;
    };
    void this.ports.scheduler.sleep(inMs, abort.signal).then(() => {
      settle();
      fire();
    }, settle);
  }

  /**
   * 到点请 ensurePaths 补 DC。没起拨（策略挡住：暂停、旧对端、模式、永久失败 hold 等）就结束这条重试链，
   * 不再排下一次：否则已武装的 disabled 探测会让 nextOutboundProbeAt 恒为 now，变成 0 ms 空转。
   * 之后由 15 s 扫描、模式切换、rearm 或下一次 DC 掉线重新拉起。
   */
  private followUpgradeRetry(nodeId: string): void {
    this.ports.ensureDc(nodeId, true);
    const pending = this.ports.dcInflight(nodeId);
    if (!pending) {
      this.cancelDcUpgradeRetry(nodeId);
      return;
    }
    const after = () => {
      if (this.ports.dcPaths(nodeId).length > 0) {
        this.ports.lostDirect().delete(nodeId);
        this.cancelDcUpgradeRetry(nodeId);
        return;
      }
      this.armDcUpgradeRetry(nodeId);
    };
    void pending.then(after, after);
  }

  private scheduleDisabledProbe(nodeId: string): void {
    if (!this.dcBreaker.isDisabled(nodeId) || !this.peerNeedsDc(nodeId)) return;
    const at = this.dcBreaker.nextOutboundProbeAt(nodeId);
    if (at == null) return;
    this.scheduleDcBreakerProbe(nodeId, at);
  }

  private onBreakerProbeFired(nodeId: string): void {
    if (!this.ports.dcCapable(nodeId)) {
      this.cancelDcUpgradeRetry(nodeId);
      return;
    }
    if (!this.peerNeedsDc(nodeId)) return;
    if (!this.ports.shouldTryDc(nodeId)) {
      this.rescheduleBlockedProbe(nodeId);
      return;
    }
    this.followUpgradeRetry(nodeId);
  }

  /** 只读查询熔断（不武装探测）；模式不允许直连时整条重试链作废。 */
  private rescheduleBlockedProbe(nodeId: string): void {
    if (this.ports.outboundDirectAllowed?.(nodeId) === false) {
      this.cancelDcUpgradeRetry(nodeId);
      return;
    }
    if (this.dcBreaker.isDisabled(nodeId)) {
      if (this.dcBreaker.outboundProbeDue(nodeId)) this.cancelDcUpgradeRetry(nodeId);
      else this.scheduleDisabledProbe(nodeId);
      return;
    }
    const snap = this.dcBreaker.snapshot(nodeId);
    if (snap.cooling) this.scheduleDcBreakerProbe(nodeId, snap.until);
    else this.cancelDcUpgradeRetry(nodeId);
  }

  private decayEscalated(source: DcRearmSource): void {
    for (const peer of this.dcBreaker.escalatedPeers()) {
      if (!this.dcBreaker.rearmDisabled(peer, source)) continue;
      this.scheduleEnsureDc(peer, forceProbeJitterMs(peer, 60_000));
    }
  }

  private scheduleEnsureDc(nodeId: string, delayMs: number): void {
    void this.ports.scheduler.sleep(delayMs, this.ports.stopSignal()).then(
      () => {
        if (this.ports.stopped()) return;
        this.ports.ensureDc(nodeId, false);
      },
      () => undefined
    );
  }

  private upgradeClearedSoft(): void {
    for (const nodeId of this.dcBreaker.clearUnstableCooldowns()) {
      this.scheduleEnsureDc(nodeId, forceProbeJitterMs(nodeId, 60_000));
    }
  }

  /** 对端还连着、能拨 DC、却没有任何打开的 DC 路径。 */
  private peerNeedsDc(nodeId: string): boolean {
    if (this.ports.stopped() || this.ports.outboundDirectAllowed?.(nodeId) === false) {
      this.cancelDcUpgradeRetry(nodeId);
      return false;
    }
    if (!this.ports.dcCapable(nodeId)) {
      this.ports.lostDirect().delete(nodeId);
      this.cancelDcUpgradeRetry(nodeId);
      return false;
    }
    const live = this.ports.live().get(nodeId);
    if (!live || live.retiring) {
      this.cancelDcUpgradeRetry(nodeId);
      return false;
    }
    if (this.ports.dcPaths(nodeId).length > 0) {
      this.ports.lostDirect().delete(nodeId);
      this.cancelDcUpgradeRetry(nodeId);
      return false;
    }
    return true;
  }
}

const CAPABILITY_REARM_DEBOUNCE_MS = 5_000;

function capabilityVersionIncreased(prev: string | null, next: string | null): boolean {
  return Boolean(prev && next && (compareSemver(next, prev) ?? 0) > 0);
}
