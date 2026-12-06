import { wsBorsh } from '@vibeterm/shared';

import type { DeviceSessionRuntimeListener } from '../tmux-client/device-session-runtime';
import {
  type PaneHistoryCursor,
  PaneHistoryCursorError,
  type PaneHistoryPage,
} from '../tmux-client/pane-history-reader';
import { DEFAULT_MAX_ACTIVE_PANES, DEFAULT_MAX_HOT_PANES } from '../tmux-client/pane-retention';
import {
  CANONICAL_PENDING_SWEEP_MS,
  ENVELOPE_BYTES,
  bytesEqual,
  bytesHex,
  copyBytes,
  defaultCreateEpoch,
} from './canonical/bytes';
import { CanonicalFrameSizer } from './canonical/frame-sizer';
import { CanonicalPaneStream } from './canonical/pane-stream';
import { applyCanonicalResize, normalizeResizeCommand } from './canonical/resize';
import { type CanonicalScreenIntentCommand, resolveIntentPaneId } from './canonical/screen-intent';
import { CanonicalScreenJobs } from './canonical/screen-jobs';
import { CanonicalShareGuard } from './canonical/share-guard';
import { CanonicalSubscriptionCoordinator } from './canonical/subscription-coordinator';
import { CanonicalTransactionSender } from './canonical/transaction-sender';
import {
  type AttachedDevice,
  CANONICAL_MAX_HISTORY_PAGE_BYTES,
  CANONICAL_MAX_INPUT_DEDUP_IDS,
  CANONICAL_MAX_PENDING_PANE_GAPS,
  CANONICAL_MAX_SCREEN_BYTES,
  type CanonicalCommand,
  type CanonicalFeedRuntime,
  type CanonicalFeedSessionOptions,
  type CanonicalFeedSessionStats,
  type CanonicalPaneTarget,
  type CanonicalResizeRequest,
  type PaneReplayPlan,
  type ResolvedTarget,
  canonicalSendAccepted,
} from './canonical/types';

export {
  CANONICAL_MAX_HISTORY_PAGE_BYTES,
  CANONICAL_MAX_INPUT_DEDUP_IDS,
  CANONICAL_MAX_PENDING_PANE_GAPS,
  CANONICAL_MAX_SCREEN_BYTES,
  type CanonicalFeedRuntime,
  type CanonicalResizeRequest,
  type CanonicalFeedSessionOptions,
  type CanonicalFeedSessionStats,
  type CanonicalSendResult,
} from './canonical/types';
export { CANONICAL_PENDING_SWEEP_MS } from './canonical/bytes';

export class CanonicalFeedSession {
  private readonly devices = new Map<string, AttachedDevice>();
  private readonly attaching = new Map<string, Promise<boolean>>();
  private readonly historyRequestIds = new Set<string>();
  private readonly inputIds = new Set<string>();
  private readonly inputIdOrder: string[] = [];
  private readonly gatewayEpoch: Uint8Array;
  private readonly maxFrameBytes: number;
  private readonly sizer: CanonicalFrameSizer;
  private readonly sender: CanonicalTransactionSender;
  private readonly stream: CanonicalPaneStream;
  private readonly subscriptions = new CanonicalSubscriptionCoordinator();
  private readonly shareGuard: CanonicalShareGuard;
  private readonly screenJobs: CanonicalScreenJobs;
  private readySent = false;
  private bootstrapped = false;
  private closed = false;
  private pendingSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingSocketDrain = false;

  constructor(private readonly options: CanonicalFeedSessionOptions) {
    this.shareGuard = new CanonicalShareGuard(options);
    this.maxFrameBytes = Math.min(
      Math.max(ENVELOPE_BYTES + 64, options.maxFrameBytes),
      wsBorsh.CANONICAL_STATE_MAX_FRAME_BYTES
    );
    const maxPendingPaneGaps = options.maxPendingPaneGaps ?? CANONICAL_MAX_PENDING_PANE_GAPS;
    if (!Number.isSafeInteger(maxPendingPaneGaps) || maxPendingPaneGaps <= 0) {
      throw new Error('pending pane gap limit must be a positive safe integer');
    }
    this.gatewayEpoch = copyBytes((options.createEpoch ?? defaultCreateEpoch)());
    if (this.gatewayEpoch.byteLength !== 16) throw new Error('gateway epoch must be 16 bytes');
    this.sizer = new CanonicalFrameSizer(this.maxFrameBytes);
    this.sender = new CanonicalTransactionSender({
      sizer: this.sizer,
      sendEvent: (event) => {
        const result = this.options.sendEvent(event);
        if (result === 'backpressured') this.awaitingSocketDrain = true;
        return result;
      },
      isClosed: () => this.closed,
      getServerEpoch: (deviceId) => this.devices.get(deviceId)?.runtime.getServerEpoch(),
    });
    this.stream = new CanonicalPaneStream({
      sender: this.sender,
      getServerEpoch: (deviceId) => this.devices.get(deviceId)?.runtime.getServerEpoch(),
      maxPendingPaneGaps,
      onPendingWork: () => this.schedulePendingSweep(),
    });
    this.screenJobs = new CanonicalScreenJobs({
      sender: this.sender,
      stream: this.stream,
      isClosed: () => this.closed,
      allowsPane: (deviceId, paneId) => this.shareGuard.allowsPane(deviceId, paneId),
    });
  }

  snapshotStats(): CanonicalFeedSessionStats {
    const stream = this.stream.snapshotStats();
    return {
      attachedRuntimes: this.devices.size,
      gatedPanes: this.stream.gatedPaneCount(),
      pendingPaneGaps: stream.pendingPaneGaps,
      pendingPaneGapLimit: stream.pendingPaneGapLimit,
      streamGapPending: stream.streamGapPending,
      inputDedupIds: this.inputIds.size,
      inputDedupLimit: CANONICAL_MAX_INPUT_DEDUP_IDS,
      paneDataDeliveries: stream.paneDataDeliveries,
      paneDataBytes: stream.paneDataBytes,
      paneDataDrops: stream.paneDataDrops,
      paneDataDropBytes: stream.paneDataDropBytes,
      pendingPaneGapOverflows: stream.pendingPaneGapOverflows,
      paneGapsSent: stream.paneGapsSent,
      paneGapsByReason: stream.paneGapsByReason,
      streamGapsSent: stream.streamGapsSent,
      ...this.screenJobs.stats(),
    };
  }

  async handleCommand(command: CanonicalCommand): Promise<void> {
    if (this.closed) return;
    this.ensureReady();
    await this.bootstrapInitialDevices();
    try {
      if ('SetPaneSubscriptions' in command) {
        await this.handleSetPaneSubscriptions(command.SetPaneSubscriptions);
      } else if ('TerminalInput' in command) {
        await this.handleTerminalInput(command.TerminalInput);
      } else if ('ResizePane' in command || 'ResizePaneV11' in command) {
        await this.handleResizePane(command);
      } else if ('RequestScreen' in command) {
        await this.handleRequestScreen(command.RequestScreen);
      } else if ('RequestScreenIntent' in command) {
        await this.handleRequestScreenIntent(command.RequestScreenIntent);
      } else if ('RequestHistory' in command) {
        await this.handleRequestHistory(command.RequestHistory);
      }
    } catch (error) {
      this.sender.sendError(
        null,
        error instanceof wsBorsh.WsBorshError ? error.code : wsBorsh.ERROR_INTERNAL_ERROR,
        error instanceof Error ? error.message : 'canonical command failed',
        false
      );
    }
  }

  async attachDevice(deviceId: string, runtime?: CanonicalFeedRuntime): Promise<boolean> {
    if (this.closed || !this.shareGuard.allowsDevice(deviceId)) return false;
    this.ensureReady();
    for (;;) {
      const inflight = this.attaching.get(deviceId);
      if (inflight) {
        await inflight;
        if (this.closed) return false;
        const existing = this.devices.get(deviceId);
        if (existing && (!runtime || existing.runtime === runtime)) return true;
        continue;
      }
      const work = this.attachDeviceExclusive(deviceId, runtime);
      this.attaching.set(deviceId, work);
      try {
        return await work;
      } finally {
        if (this.attaching.get(deviceId) === work) this.attaching.delete(deviceId);
      }
    }
  }

  detachDevice(deviceId: string): void {
    const attached = this.devices.get(deviceId);
    if (!attached) return;
    this.stream.flushPaneDataBatchesForDevice(deviceId);
    this.devices.delete(deviceId);
    attached.lease.close();
    attached.detachListener();
    this.screenJobs.cancelDevice(deviceId);
    this.options.onDeviceDetached?.(deviceId, attached.runtime);
  }

  private async attachDeviceExclusive(
    deviceId: string,
    runtime?: CanonicalFeedRuntime
  ): Promise<boolean> {
    if (this.closed) return false;
    const existing = this.devices.get(deviceId);
    if (existing && (!runtime || existing.runtime === runtime)) return true;
    if (existing) this.detachDevice(deviceId);
    const resolved = runtime ?? (await this.options.resolveRuntime(deviceId));
    if (!resolved || this.closed) return false;
    const raced = this.devices.get(deviceId);
    if (raced && raced.runtime === resolved && (!runtime || raced.runtime === runtime)) {
      return true;
    }
    if (raced) this.detachDevice(deviceId);
    return this.installAttachedDevice(deviceId, resolved);
  }

  private installAttachedDevice(deviceId: string, resolved: CanonicalFeedRuntime): boolean {
    let attached: AttachedDevice | null = null;
    const lease = resolved.attachPaneConsumer({
      onData: (segment) => this.stream.handlePaneData(deviceId, segment),
      onGap: (gap) => this.stream.handlePaneGap(deviceId, gap),
    });
    const listener: DeviceSessionRuntimeListener = {
      onMetadataPatch: (patch) => {
        if (!attached) return;
        this.revokeOutOfScopeSubscriptions();
        if (!this.sizer.eventFits({ SourceMetadataPatch: patch })) {
          this.requestMetadataRebase(attached);
          return;
        }
        if (!canonicalSendAccepted(this.sender.send({ SourceMetadataPatch: patch }))) {
          attached.metadataNeedsRebase = true;
          this.schedulePendingSweep();
        }
      },
      onMetadataRebaseRequired: () => {
        if (!attached) return;
        this.revokeOutOfScopeSubscriptions();
        this.requestMetadataRebase(attached);
      },
      onClose: () => {
        if (!attached) return;
        attached.metadataNeedsRebase = true;
        this.stream.sendOrQueueStreamGap(wsBorsh.SOURCE_GAP_REASON_EPOCH_CHANGED);
        this.schedulePendingSweep();
      },
    };
    let detachListener = () => {};
    try {
      detachListener = resolved.subscribe(listener);
    } catch (error) {
      lease.close();
      throw error;
    }
    if (this.closed) {
      lease.close();
      detachListener();
      return false;
    }
    attached = {
      deviceId,
      runtime: resolved,
      lease,
      detachListener,
      metadataNeedsRebase: true,
    };
    this.devices.set(deviceId, attached);
    this.options.onDeviceAttached?.(deviceId, resolved);
    this.sender.sendMetadataSnapshot(attached);
    this.schedulePendingSweep();
    return true;
  }

  private requestMetadataRebase(attached: AttachedDevice): void {
    if (attached.metadataNeedsRebase) {
      this.schedulePendingSweep();
      return;
    }
    attached.metadataNeedsRebase = true;
    this.sender.sendMetadataSnapshot(attached);
    this.schedulePendingSweep();
  }

  // pending 项原本只由 Bun 的 drain 回调推进，而 drain 仅在 socket 曾经背压后排空时派发。
  // 当发送因非背压原因失败（例如 socket 暂时不可发）时，drain 永远不会到来，
  // 这些 pending 项会无限期挂起：metadata 不再刷新、pane gap 不再补、首屏也不再重启。
  // 因此在存在 pending 时挂一个低频兜底 tick，让推进不依赖 drain 事件。
  private schedulePendingSweep(): void {
    if (this.closed || this.pendingSweepTimer !== null) return;
    if (
      !this.stream.hasPendingWork() &&
      !Array.from(this.devices.values()).some((device) => device.metadataNeedsRebase)
    ) {
      return;
    }
    this.pendingSweepTimer = setTimeout(() => {
      this.pendingSweepTimer = null;
      if (this.closed) return;
      if (this.awaitingSocketDrain) return;
      this.onDrain();
    }, CANONICAL_PENDING_SWEEP_MS);
    this.pendingSweepTimer.unref?.();
  }

  onDrain(): void {
    if (this.closed) return;
    this.awaitingSocketDrain = false;
    if (!this.stream.flushStreamGapOnDrain()) {
      this.schedulePendingSweep();
      return;
    }
    for (const device of this.devices.values()) {
      if (device.metadataNeedsRebase) this.sender.sendMetadataSnapshot(device);
    }
    // gap 发出即止：首屏一律由客户端 RequestScreenSnapshot 驱动。
    // 在此自动重拍会把快照压回同一条仍拥塞的 socket，失败后再 gap，形成正反馈。
    this.stream.flushPaneGapsOnDrain();
    this.schedulePendingSweep();
  }

  onCarrierFallback(): void {
    if (this.closed) return;
    this.awaitingSocketDrain = false;
    this.stream.discardPaneDataBatches();
    this.stream.sendOrQueueStreamGap(wsBorsh.SOURCE_GAP_REASON_CACHE_EVICTED);
    for (const device of this.devices.values()) device.metadataNeedsRebase = true;
    this.schedulePendingSweep();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stream.discardPaneDataBatches();
    this.screenJobs.clear();
    this.historyRequestIds.clear();
    this.stream.clearPending();
    this.awaitingSocketDrain = false;
    if (this.pendingSweepTimer !== null) {
      clearTimeout(this.pendingSweepTimer);
      this.pendingSweepTimer = null;
    }
    for (const deviceId of Array.from(this.devices.keys())) this.detachDevice(deviceId);
  }

  private ensureReady(): void {
    if (this.readySent) return;
    this.readySent = true;
    this.sender.send({
      FeedReady: {
        gatewayEpoch: copyBytes(this.gatewayEpoch),
        maxFrameBytes: this.maxFrameBytes,
        maxActivePanes: DEFAULT_MAX_ACTIVE_PANES,
        maxHotPanes: DEFAULT_MAX_HOT_PANES,
        maxScreenBytes: CANONICAL_MAX_SCREEN_BYTES,
        maxHistoryPageBytes: CANONICAL_MAX_HISTORY_PAGE_BYTES,
      },
    });
  }

  private async bootstrapInitialDevices(): Promise<void> {
    if (this.bootstrapped) return;
    this.bootstrapped = true;
    await Promise.all(
      Array.from(this.options.initialDeviceIds?.() ?? [], (deviceId) => this.attachDevice(deviceId))
    );
  }

  private async ensureDevice(deviceId: string): Promise<AttachedDevice | null> {
    if (!this.shareGuard.allowsDevice(deviceId)) return null;
    const existing = this.devices.get(deviceId);
    if (existing) return existing;
    return (await this.attachDevice(deviceId)) ? (this.devices.get(deviceId) ?? null) : null;
  }

  private async handleSetPaneSubscriptions(command: {
    generation: bigint;
    activePanes: wsBorsh.CanonicalPaneSubscription[];
    hotPanes: wsBorsh.CanonicalPaneSubscription[];
  }): Promise<void> {
    const scoped = this.shareGuard.partitionSubscriptions(command.activePanes, command.hotPanes);
    const requestedDeviceIds = new Set(
      [...scoped.activePanes, ...scoped.hotPanes].map((subscription) => subscription.pane.deviceId)
    );
    await Promise.all(Array.from(requestedDeviceIds, (deviceId) => this.ensureDevice(deviceId)));

    const applied = this.subscriptions.apply(
      command.generation,
      scoped.activePanes,
      scoped.hotPanes,
      this.devices.values()
    );
    applied.rejected.push(...scoped.rejected);

    // raw 直通语义：订阅集合变化只取消「不再被订阅」pane 的首屏任务；
    // 仍在集合内的任务不受后续 pane 挂载影响。
    this.screenJobs.cancelUnretained(applied.retainedKeys);
    this.sender.send({
      SubscriptionApplied: {
        generation: applied.generation,
        activePanes: applied.activePanes,
        hotPanes: applied.hotPanes,
        rejected: applied.rejected,
      },
    });
    this.applyReplay(applied.replay);
  }

  /**
   * pane 被移出 scope window 时服务端主动撤销租约订阅：
   * 只靠出站过滤的话，订阅仍在消耗设备级配额并继续处理输出。
   */
  private revokeOutOfScopeSubscriptions(): void {
    if (!this.options.shareScope || this.closed) return;
    const revoked = this.subscriptions.revokeOutOfScope(
      (deviceId, paneId) => this.shareGuard.allowsPane(deviceId, paneId),
      this.devices.values()
    );
    for (const key of revoked) {
      this.screenJobs.cancelKey(key);
      this.stream.dropPaneDataBatch(key);
    }
  }

  private applyReplay(replay: ReadonlyArray<{ deviceId: string; plans: PaneReplayPlan[] }>): void {
    for (const { deviceId, plans } of replay) {
      for (const plan of plans) {
        if (plan.gap) this.stream.handlePaneGap(deviceId, plan.gap);
        if (plan.needsScreen) continue;
        for (const segment of plan.segments) this.stream.sendPaneData(deviceId, segment);
      }
    }
  }

  private async handleTerminalInput(command: {
    requestId: Uint8Array;
    pane: CanonicalPaneTarget;
    paneEpoch: Uint8Array;
    inputId: Uint8Array;
    data: Uint8Array;
  }): Promise<void> {
    const target = await this.resolveTarget(command.pane, command.requestId);
    if (!target) return;
    if (!bytesEqual(command.paneEpoch, target.pane.paneEpoch)) {
      this.stream.sendTargetGap(command.pane, command.paneEpoch, 0n, target.pane.paneEpoch, 0n);
      return;
    }
    const inputId = bytesHex(command.inputId);
    if (this.inputIds.has(inputId)) return;
    this.inputIds.add(inputId);
    this.inputIdOrder.push(inputId);
    while (this.inputIdOrder.length > CANONICAL_MAX_INPUT_DEDUP_IDS) {
      const removed = this.inputIdOrder.shift();
      if (removed) this.inputIds.delete(removed);
    }
    this.stream.noteInput(target.device.deviceId, target.pane.paneId);
    target.device.runtime.sendInputBytes(target.pane.paneId, command.data);
  }

  private async handleResizePane(command: CanonicalCommand): Promise<void> {
    const resize = normalizeResizeCommand(command);
    if (!resize) return;
    const target = await this.resolveTarget(resize.pane, resize.requestId);
    if (!target) return;
    if (resize.rows < 2 || resize.cols < 2) {
      this.sender.sendError(
        resize.requestId,
        wsBorsh.ERROR_INVALID_FRAME,
        'invalid pane size',
        false
      );
      return;
    }
    applyCanonicalResize(resize, target, this.options.resizePane);
  }

  private async handleRequestScreen(command: {
    requestId: Uint8Array;
    pane: CanonicalPaneTarget;
    byteLimit: number;
  }): Promise<void> {
    // 同一 requestId 只做一笔：意图与迟到的旧式 RequestScreen 撞在一起时不重复抓屏。
    // 只挡在途的那一笔——出错/被 gap 作废后客户端会拿同一个 requestId 重试，那次必须放行。
    if (this.screenJobs.hasInFlightRequest(command.requestId)) return;
    const target = await this.resolveTarget(command.pane, command.requestId);
    if (!target) return;
    if (command.byteLimit < 64) {
      this.sender.sendError(
        command.requestId,
        wsBorsh.ERROR_INVALID_FRAME,
        'screen byte limit too small',
        false
      );
      return;
    }
    void this.screenJobs.start(
      target.device,
      target.pane,
      command.requestId,
      Math.min(command.byteLimit, CANONICAL_MAX_SCREEN_BYTES)
    );
  }

  /**
   * HELLO_C2S 内嵌的首屏意图：attach 后先落地订阅再抓屏，
   * SubscriptionApplied 与 Screen* 落在同一回复 burst。
   */
  async applyHelloScreenIntent(command: CanonicalScreenIntentCommand): Promise<void> {
    if (this.closed) return;
    this.ensureReady();
    await this.bootstrapInitialDevices();
    const device = await this.ensureDevice(command.deviceId);
    const serverEpoch = device?.runtime.getServerEpoch() ?? null;
    const paneId = device
      ? ((command.paneId && device.runtime.getPaneIdentity(command.paneId)
          ? command.paneId
          : null) ?? resolveIntentPaneId(device.runtime, command.windowId))
      : null;
    if (!device || !serverEpoch || !paneId) {
      await this.handleRequestScreenIntent(command);
      return;
    }
    if (this.shareGuard.allowsPane(command.deviceId, paneId)) {
      await this.handleSetPaneSubscriptions({
        generation: 1n,
        activePanes: [{ pane: { deviceId: command.deviceId, serverEpoch, paneId }, cursor: null }],
        hotPanes: [],
      });
    }
    await this.handleRequestScreenIntent(command);
  }

  private async handleRequestScreenIntent(command: CanonicalScreenIntentCommand): Promise<void> {
    const device = await this.ensureDevice(command.deviceId);
    const serverEpoch = device?.runtime.getServerEpoch();
    // 客户端给的是本地拓扑里的占位 pane，attach 之前就可能已经没了：
    // 认不出来就回落到（指定 window 或设备活动 window 的）活动 pane，别让首屏空手而归
    const paneId = device
      ? ((command.paneId && device.runtime.getPaneIdentity(command.paneId)
          ? command.paneId
          : null) ?? resolveIntentPaneId(device.runtime, command.windowId))
      : null;
    if (!device || !serverEpoch || !paneId) {
      this.sender.sendError(
        command.requestId,
        wsBorsh.ERROR_TMUX_TARGET_NOT_FOUND,
        'pane not found',
        false
      );
      return;
    }
    await this.handleRequestScreen({
      requestId: command.requestId,
      pane: { deviceId: command.deviceId, serverEpoch, paneId },
      byteLimit: command.byteLimit,
    });
  }

  private async handleRequestHistory(command: {
    requestId: Uint8Array;
    pane: CanonicalPaneTarget;
    beforeCursor: PaneHistoryCursor | null;
    byteLimit: number;
  }): Promise<void> {
    const requestId = bytesHex(command.requestId);
    if (this.historyRequestIds.has(requestId)) return;
    this.historyRequestIds.add(requestId);
    try {
      await this.handleRequestHistoryOnce(command);
    } finally {
      this.historyRequestIds.delete(requestId);
    }
  }

  private async handleRequestHistoryOnce(command: {
    requestId: Uint8Array;
    pane: CanonicalPaneTarget;
    beforeCursor: PaneHistoryCursor | null;
    byteLimit: number;
  }): Promise<void> {
    const target = await this.resolveTarget(command.pane, command.requestId);
    if (!target) return;
    const byteLimit = Math.min(command.byteLimit, CANONICAL_MAX_HISTORY_PAGE_BYTES);
    if (byteLimit === 0) {
      this.sender.sendError(
        command.requestId,
        wsBorsh.ERROR_INVALID_FRAME,
        'history byte limit is zero',
        false
      );
      return;
    }
    let page: PaneHistoryPage | null;
    try {
      page = await target.device.runtime.readPaneHistory(
        target.pane.paneId,
        command.beforeCursor,
        byteLimit
      );
    } catch (error) {
      if (error instanceof PaneHistoryCursorError) {
        this.sender.sendError(command.requestId, wsBorsh.ERROR_TMUX_NOT_READY, error.message, true);
        return;
      }
      throw error;
    }
    if (!page || !this.shareGuard.allowsPane(target.device.deviceId, target.pane.paneId)) {
      this.sender.sendError(
        command.requestId,
        wsBorsh.ERROR_TMUX_TARGET_NOT_FOUND,
        'pane not found',
        false
      );
      return;
    }
    if (
      !this.sender.sendHistoryTransaction(target.target, command.requestId, page, (key) =>
        this.stream.flushPaneDataBatch(key)
      )
    ) {
      this.stream.sendOrQueueStreamGap(wsBorsh.SOURCE_GAP_REASON_CACHE_EVICTED);
    }
  }

  private async resolveTarget(
    target: CanonicalPaneTarget,
    requestId: Uint8Array | null
  ): Promise<ResolvedTarget | null> {
    const device = await this.ensureDevice(target.deviceId);
    const serverEpoch = device?.runtime.getServerEpoch();
    const pane = device?.runtime.getPaneIdentity(target.paneId);
    if (
      !device ||
      !serverEpoch ||
      !pane ||
      !this.shareGuard.allowsPane(device.deviceId, pane.paneId)
    ) {
      this.sender.sendError(
        requestId,
        wsBorsh.ERROR_TMUX_TARGET_NOT_FOUND,
        'pane not found',
        false
      );
      return null;
    }
    if (!bytesEqual(target.serverEpoch, serverEpoch)) {
      this.stream.sendOrQueueStreamGap(wsBorsh.SOURCE_GAP_REASON_EPOCH_CHANGED);
      return null;
    }
    return {
      device,
      pane,
      target: { deviceId: target.deviceId, serverEpoch, paneId: target.paneId },
    };
  }
}
