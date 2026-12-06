import { endsSynchronizedFrame, wsBorsh } from '@vibeterm/shared';
import {
  DEFAULT_MAX_REPLAY_BYTES_PER_PANE,
  type PaneDataSegment,
  type PaneReplayGap,
  canonicalMaxHeldPaneBytes,
} from '../../tmux-client/pane-retention';
import {
  GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS,
  GATEWAY_TERM_OUTPUT_BATCH_MAX_BYTES,
  GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS,
  GATEWAY_TERM_OUTPUT_INTERACTIVE_WINDOW_MS,
} from '../terminal-output-batching';
import { bytesEqual, copyBytes, paneKey } from './bytes';
import type { CanonicalTransactionSender } from './transaction-sender';
import {
  type CanonicalEvent,
  type CanonicalPaneTarget,
  type CanonicalSendResult,
  canonicalSendAccepted,
} from './types';

interface PendingPaneDataBatch {
  deviceId: string;
  paneId: string;
  paneEpoch: Uint8Array;
  seqStart: bigint;
  seqEnd: bigint;
  chunks: Uint8Array[];
  length: number;
  timer: unknown;
}

export const CANONICAL_MAX_HELD_PANE_BYTES = DEFAULT_MAX_REPLAY_BYTES_PER_PANE;

function sourceGapReason(reason: PaneReplayGap['reason']): number {
  if (reason === 'epoch_changed') return wsBorsh.SOURCE_GAP_REASON_EPOCH_CHANGED;
  if (reason === 'cache_evicted') return wsBorsh.SOURCE_GAP_REASON_CACHE_EVICTED;
  return wsBorsh.SOURCE_GAP_REASON_PANE_GAP;
}

export interface CanonicalPaneStreamOptions {
  sender: CanonicalTransactionSender;
  getServerEpoch: (deviceId: string) => Uint8Array | null | undefined;
  maxPendingPaneGaps: number;
  onPendingWork: () => void;
  now?: () => number;
  scheduleTimer?: (callback: () => void, delayMs: number) => unknown;
  cancelTimer?: (handle: unknown) => void;
}

export interface CanonicalPaneStreamStats {
  pendingPaneGaps: number;
  pendingPaneGapLimit: number;
  streamGapPending: boolean;
  paneDataDeliveries: number;
  paneDataBytes: number;
  paneDataDrops: number;
  paneDataDropBytes: number;
  pendingPaneGapOverflows: number;
  paneGapsSent: number;
  paneGapsByReason: Record<PaneReplayGap['reason'], number>;
  streamGapsSent: number;
}

export class CanonicalPaneStream {
  private readonly paneSendGaps = new Map<string, PaneReplayGap>();
  private readonly paneDataBatches = new Map<string, PendingPaneDataBatch>();
  private readonly paneDataLastFlushAt = new Map<string, number>();
  private readonly paneInputAt = new Map<string, number>();
  private readonly paneDataHolds = new Set<string>();
  private readonly paneDataHoldOverflows = new Set<string>();
  private streamGapPendingReason: number | null = null;
  private paneDataDeliveries = 0;
  private paneDataBytes = 0;
  private paneDataDrops = 0;
  private paneDataDropBytes = 0;
  private pendingPaneGapOverflows = 0;
  private paneGapsSent = 0;
  private readonly paneGapsByReason: Record<PaneReplayGap['reason'], number> = {
    pane_gap: 0,
    epoch_changed: 0,
    cache_evicted: 0,
  };
  private streamGapsSent = 0;

  constructor(private readonly options: CanonicalPaneStreamOptions) {}

  snapshotStats(): CanonicalPaneStreamStats {
    return {
      pendingPaneGaps: this.paneSendGaps.size,
      pendingPaneGapLimit: this.options.maxPendingPaneGaps,
      streamGapPending: this.streamGapPendingReason !== null,
      paneDataDeliveries: this.paneDataDeliveries,
      paneDataBytes: this.paneDataBytes,
      paneDataDrops: this.paneDataDrops,
      paneDataDropBytes: this.paneDataDropBytes,
      pendingPaneGapOverflows: this.pendingPaneGapOverflows,
      paneGapsSent: this.paneGapsSent,
      paneGapsByReason: { ...this.paneGapsByReason },
      streamGapsSent: this.streamGapsSent,
    };
  }

  hasPendingWork(): boolean {
    return this.streamGapPendingReason !== null || this.paneSendGaps.size > 0;
  }

  gatedPaneCount(): number {
    return this.paneDataHolds.size;
  }

  // tmux 一次整屏重绘会以几十个独立 %output 到达；
  // 合帧，canonical 路径若逐段直发，同样的重绘就变成几十个独立帧一路放大到客户端
  // （每帧独立编码/加密/系统调用，公网上被 RTT 摊开跨渲染帧到达，表现为逐行扫描式重绘，
  // 客户端主线程也被 message 洪水填满拖慢输入）。此处按 legacy 相同参数（16ms/64KiB）
  // 对 seq 连续的同 pane 段合帧：缓冲为空且距上次 flush ≥ delay 时 leading-edge（0 延迟
  // 调度，同轮 burst 仍合帧），随后进入 delay 冷却窗口按 trailing 合帧。发出任何同 pane
  // 的 gap/快照/目标 gap 前必须先 flush，保持 pane 内事件全序。
  handlePaneData(deviceId: string, segment: PaneDataSegment): void {
    const key = paneKey(deviceId, segment.paneId);
    const held = this.paneDataHolds.has(key);
    const pending = this.paneDataBatches.get(key);
    if (held && this.dropHeldPaneDataOnOverflow(key, pending, segment)) return;
    if (pending) {
      if (bytesEqual(pending.paneEpoch, segment.paneEpoch) && pending.seqEnd === segment.seqStart) {
        const frameEnd = endsSynchronizedFrame(pending.chunks.at(-1), segment.data);
        pending.chunks.push(segment.data);
        pending.length += segment.data.byteLength;
        pending.seqEnd = segment.seqEnd;
        if (!held && (frameEnd || pending.length >= GATEWAY_TERM_OUTPUT_BATCH_MAX_BYTES)) {
          this.flushPaneDataBatch(key);
        }
        return;
      }
      this.flushPaneDataBatch(key, held);
    }
    if (
      !held &&
      (segment.data.byteLength >= GATEWAY_TERM_OUTPUT_BATCH_MAX_BYTES ||
        endsSynchronizedFrame(undefined, segment.data))
    ) {
      this.sendPaneData(deviceId, segment);
      this.markFlushed(key);
      return;
    }
    this.paneDataBatches.set(key, {
      deviceId,
      paneId: segment.paneId,
      paneEpoch: segment.paneEpoch,
      seqStart: segment.seqStart,
      seqEnd: segment.seqEnd,
      chunks: [segment.data],
      length: segment.data.byteLength,
      timer: held ? null : this.armPaneDataTimer(key),
    });
  }

  private dropHeldPaneDataOnOverflow(
    key: string,
    pending: PendingPaneDataBatch | undefined,
    segment: PaneDataSegment
  ): boolean {
    if (this.paneDataHoldOverflows.has(key)) {
      this.recordPaneDataDrop(segment.data.byteLength);
      return true;
    }
    const heldBytes = (pending?.length ?? 0) + segment.data.byteLength;
    if (heldBytes <= canonicalMaxHeldPaneBytes()) return false;
    if (pending?.timer != null) this.cancelTimer(pending.timer);
    this.paneDataBatches.delete(key);
    this.paneDataHoldOverflows.add(key);
    this.recordPaneDataDrop(heldBytes);
    this.sendOrQueueStreamGap(wsBorsh.SOURCE_GAP_REASON_RESOURCE_EXHAUSTED);
    return true;
  }

  /** 记录 pane 刚收到输入：其后 100 ms 内的输出不再等 16 ms 冷却，已排队的批次立即改为 0 延迟。 */
  noteInput(deviceId: string, paneId: string): void {
    const key = paneKey(deviceId, paneId);
    const now = this.now();
    while (this.paneInputAt.size > 0) {
      const oldest = this.paneInputAt.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      if (
        this.paneInputAt.size < GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS &&
        now - oldest[1] < GATEWAY_TERM_OUTPUT_INTERACTIVE_WINDOW_MS
      ) {
        break;
      }
      this.paneInputAt.delete(oldest[0]);
    }
    this.paneInputAt.delete(key);
    this.paneInputAt.set(key, now);
    const pending = this.paneDataBatches.get(key);
    if (pending?.timer == null) return;
    this.cancelTimer(pending.timer);
    pending.timer = this.armPaneDataTimer(key);
  }

  holdPaneDataBatch(key: string): void {
    this.paneDataHolds.add(key);
    this.paneDataHoldOverflows.delete(key);
    const pending = this.paneDataBatches.get(key);
    if (pending?.timer == null) return;
    this.cancelTimer(pending.timer);
    pending.timer = null;
  }

  releasePaneDataBatch(key: string): void {
    const held = this.paneDataHolds.delete(key);
    this.paneDataHoldOverflows.delete(key);
    if (!held) return;
    this.flushPaneDataBatch(key);
  }

  hasPaneDataHoldOverflow(key: string): boolean {
    return this.paneDataHoldOverflows.has(key);
  }

  flushPaneDataBatch(key: string, force = false): void {
    if (!force && this.paneDataHolds.has(key)) return;
    const pending = this.paneDataBatches.get(key);
    if (!pending) return;
    if (pending.timer != null) this.cancelTimer(pending.timer);
    this.paneDataBatches.delete(key);
    const data = concatChunks(pending.chunks, pending.length);
    this.markFlushed(key);
    this.sendPaneData(pending.deviceId, {
      paneId: pending.paneId,
      paneEpoch: pending.paneEpoch,
      seqStart: pending.seqStart,
      seqEnd: pending.seqEnd,
      data,
    });
  }

  flushPaneDataBatchesForDevice(deviceId: string): void {
    for (const key of Array.from(this.paneDataHolds)) {
      if (key.startsWith(`${deviceId}\0`)) this.paneDataHolds.delete(key);
    }
    for (const key of Array.from(this.paneDataHoldOverflows)) {
      if (key.startsWith(`${deviceId}\0`)) this.paneDataHoldOverflows.delete(key);
    }
    for (const key of Array.from(this.paneDataBatches.keys())) {
      if (key.startsWith(`${deviceId}\0`)) this.flushPaneDataBatch(key);
    }
    for (const key of this.paneDataLastFlushAt.keys()) {
      if (key.startsWith(`${deviceId}\0`)) this.paneDataLastFlushAt.delete(key);
    }
    for (const key of this.paneInputAt.keys()) {
      if (key.startsWith(`${deviceId}\0`)) this.paneInputAt.delete(key);
    }
  }

  /** 丢弃某个 pane 的待发批次与待发 gap（订阅被撤销时用，不能再把数据发出去）。 */
  dropPaneDataBatch(key: string): void {
    const pending = this.paneDataBatches.get(key);
    if (pending?.timer != null) this.cancelTimer(pending.timer);
    this.paneDataBatches.delete(key);
    this.paneDataLastFlushAt.delete(key);
    this.paneInputAt.delete(key);
    this.paneDataHolds.delete(key);
    this.paneDataHoldOverflows.delete(key);
    this.paneSendGaps.delete(key);
  }

  discardPaneDataBatches(): void {
    for (const pending of this.paneDataBatches.values()) {
      if (pending.timer != null) this.cancelTimer(pending.timer);
    }
    this.paneDataBatches.clear();
    this.paneDataLastFlushAt.clear();
    this.paneInputAt.clear();
    this.paneDataHolds.clear();
    this.paneDataHoldOverflows.clear();
  }

  handlePaneGap(deviceId: string, gap: PaneReplayGap): void {
    this.flushPaneDataBatch(paneKey(deviceId, gap.paneId), true);
    if (!canonicalSendAccepted(this.sendPaneGap(deviceId, gap))) {
      this.queuePaneGap(paneKey(deviceId, gap.paneId), gap);
    }
  }

  sendPaneData(deviceId: string, segment: PaneDataSegment): boolean {
    const serverEpoch = this.options.getServerEpoch(deviceId);
    if (!serverEpoch) {
      this.recordPaneDataDrop(segment.data.byteLength);
      return false;
    }
    const key = paneKey(deviceId, segment.paneId);
    const target = { deviceId, serverEpoch, paneId: segment.paneId };
    const maxDataBytes = this.options.sender.sizer.maxPaneDataBytes(target, segment.paneEpoch);
    if (maxDataBytes <= 0) {
      this.recordPaneDataDrop(segment.data.byteLength);
      return false;
    }
    let offset = 0;
    while (offset < segment.data.byteLength) {
      // sendEvent 同步把 payload 拷进独立 frame，视图只活到 serialize 结束。
      const data = segment.data.subarray(offset, offset + maxDataBytes);
      const seqStart = segment.seqStart + BigInt(offset);
      const event: CanonicalEvent = {
        PaneData: {
          pane: target,
          paneEpoch: copyBytes(segment.paneEpoch),
          seqStart,
          seqEnd: seqStart + BigInt(data.byteLength),
          data,
        },
      };
      const result = this.options.sender.sendFitted(event);
      if (result === 'backpressured') {
        this.paneDataDeliveries += 1;
        this.paneDataBytes += data.byteLength;
        offset += data.byteLength;
        if (offset < segment.data.byteLength) {
          this.recordPaneDataDrop(segment.data.byteLength - offset);
          this.queuePaneGap(key, {
            paneId: segment.paneId,
            paneEpoch: copyBytes(segment.paneEpoch),
            reason: 'pane_gap',
            expectedPaneEpoch: copyBytes(segment.paneEpoch),
            expectedSeq: segment.seqStart + BigInt(offset),
            availableSeq: segment.seqEnd,
          });
          return false;
        }
        return true;
      }
      if (!canonicalSendAccepted(result)) {
        const gap: PaneReplayGap = {
          paneId: segment.paneId,
          paneEpoch: copyBytes(segment.paneEpoch),
          reason: 'pane_gap',
          expectedPaneEpoch: copyBytes(segment.paneEpoch),
          expectedSeq: seqStart,
          availableSeq: segment.seqEnd,
        };
        this.recordPaneDataDrop(segment.data.byteLength - offset);
        this.queuePaneGap(key, gap);
        return false;
      }
      this.paneDataDeliveries += 1;
      this.paneDataBytes += data.byteLength;
      offset += data.byteLength;
    }
    return true;
  }

  sendPaneGap(deviceId: string, gap: PaneReplayGap): CanonicalSendResult {
    const serverEpoch = this.options.getServerEpoch(deviceId);
    if (!serverEpoch) return false;
    const sent = this.options.sender.send({
      SourceGap: {
        reason: sourceGapReason(gap.reason),
        scope: {
          Pane: {
            pane: { deviceId, serverEpoch, paneId: gap.paneId },
            expectedPaneEpoch: copyBytes(gap.expectedPaneEpoch),
            availablePaneEpoch: copyBytes(gap.paneEpoch),
            expectedSeq: gap.expectedSeq,
            availableSeq: gap.availableSeq,
          },
        },
      },
    });
    if (canonicalSendAccepted(sent)) {
      this.paneGapsSent += 1;
      this.paneGapsByReason[gap.reason] += 1;
    }
    return sent;
  }

  sendTargetGap(
    target: CanonicalPaneTarget,
    expectedPaneEpoch: Uint8Array,
    expectedSeq: bigint,
    availablePaneEpoch: Uint8Array,
    availableSeq: bigint
  ): void {
    this.flushPaneDataBatch(paneKey(target.deviceId, target.paneId), true);
    const sent = this.options.sender.send({
      SourceGap: {
        reason: wsBorsh.SOURCE_GAP_REASON_EPOCH_CHANGED,
        scope: {
          Pane: {
            pane: target,
            expectedPaneEpoch,
            availablePaneEpoch,
            expectedSeq,
            availableSeq,
          },
        },
      },
    });
    if (canonicalSendAccepted(sent)) {
      this.paneGapsSent += 1;
      this.paneGapsByReason.epoch_changed += 1;
    }
  }

  sendStreamGap(reason: number): CanonicalSendResult {
    const sent = this.options.sender.send({
      SourceGap: {
        reason,
        scope: { Stream: {} },
      },
    });
    if (canonicalSendAccepted(sent)) this.streamGapsSent += 1;
    return sent;
  }

  sendOrQueueStreamGap(reason: number): void {
    if (!canonicalSendAccepted(this.sendStreamGap(reason))) {
      this.streamGapPendingReason = reason;
      this.options.onPendingWork();
    }
  }

  queuePaneGap(key: string, gap: PaneReplayGap): void {
    if (this.streamGapPendingReason !== null || this.paneSendGaps.has(key)) {
      if (this.streamGapPendingReason === null) this.paneSendGaps.set(key, gap);
      this.options.onPendingWork();
      return;
    }
    if (this.paneSendGaps.size < this.options.maxPendingPaneGaps) {
      this.paneSendGaps.set(key, gap);
      this.options.onPendingWork();
      return;
    }
    this.pendingPaneGapOverflows += 1;
    this.paneSendGaps.clear();
    this.streamGapPendingReason = wsBorsh.SOURCE_GAP_REASON_PANE_GAP;
    this.options.onPendingWork();
  }

  // 快照屏障（baseSeq）前的待发数据已包含在快照正文里，直接发出会紧贴在 ScreenBegin
  // 之前到达、被客户端 reset 抹掉的是屏障之后的部分——因此按 baseSeq 切分：
  // ≤baseSeq 丢弃（快照取代之），>baseSeq 扣到 ScreenCommit 之后补发。
  splitPaneDataBatchAtBase(
    key: string,
    paneEpoch: Uint8Array,
    baseSeq: bigint
  ): PaneDataSegment | null {
    const pending = this.paneDataBatches.get(key);
    if (!pending) return null;
    if (!bytesEqual(pending.paneEpoch, paneEpoch)) {
      this.flushPaneDataBatch(key, true);
      return null;
    }
    if (pending.timer != null) this.cancelTimer(pending.timer);
    this.paneDataBatches.delete(key);
    if (pending.seqEnd <= baseSeq) return null;
    let data = concatChunks(pending.chunks, pending.length);
    let seqStart = pending.seqStart;
    if (seqStart < baseSeq) {
      data = data.subarray(Number(baseSeq - seqStart));
      seqStart = baseSeq;
    }
    if (data.byteLength === 0) return null;
    return {
      paneId: pending.paneId,
      paneEpoch: pending.paneEpoch,
      seqStart,
      seqEnd: pending.seqEnd,
      data,
    };
  }

  flushStreamGapOnDrain(): boolean {
    if (this.streamGapPendingReason === null) return true;
    if (!canonicalSendAccepted(this.sendStreamGap(this.streamGapPendingReason))) return false;
    this.streamGapPendingReason = null;
    this.paneSendGaps.clear();
    return true;
  }

  flushPaneGapsOnDrain(): void {
    for (const [key, gap] of Array.from(this.paneSendGaps)) {
      if (!canonicalSendAccepted(this.sendPaneGap(key.split('\0')[0] ?? '', gap))) continue;
      this.paneSendGaps.delete(key);
    }
  }

  clearPending(): void {
    this.paneSendGaps.clear();
    this.streamGapPendingReason = null;
  }

  private recordPaneDataDrop(bytes: number): void {
    this.paneDataDrops += 1;
    this.paneDataDropBytes += Math.max(0, bytes);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private isInteractive(key: string): boolean {
    const at = this.paneInputAt.get(key);
    return at !== undefined && this.now() - at < GATEWAY_TERM_OUTPUT_INTERACTIVE_WINDOW_MS;
  }

  private nextDelayMs(key: string): number {
    if (this.isInteractive(key)) return 0;
    const last = this.paneDataLastFlushAt.get(key);
    if (last === undefined) return 0;
    const elapsed = this.now() - last;
    if (elapsed >= GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS) {
      this.paneDataLastFlushAt.delete(key);
      return 0;
    }
    return GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS - elapsed;
  }

  private markFlushed(key: string): void {
    const now = this.now();
    while (this.paneDataLastFlushAt.size > 0) {
      const oldest = this.paneDataLastFlushAt.entries().next().value as
        | [string, number]
        | undefined;
      if (!oldest) break;
      if (
        this.paneDataLastFlushAt.size < GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS &&
        now - oldest[1] < GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS
      ) {
        break;
      }
      this.paneDataLastFlushAt.delete(oldest[0]);
    }
    this.paneDataLastFlushAt.delete(key);
    this.paneDataLastFlushAt.set(key, now);
    while (this.paneDataLastFlushAt.size > GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS) {
      const oldest = this.paneDataLastFlushAt.keys().next().value;
      if (oldest === undefined) break;
      this.paneDataLastFlushAt.delete(oldest);
    }
  }

  private armPaneDataTimer(key: string): unknown {
    const schedule =
      this.options.scheduleTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    return schedule(() => this.flushPaneDataBatch(key), this.nextDelayMs(key));
  }

  private cancelTimer(handle: unknown): void {
    if (this.options.cancelTimer) {
      this.options.cancelTimer(handle);
      return;
    }
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

function concatChunks(chunks: Uint8Array[], length: number): Uint8Array {
  const first = chunks[0];
  if (chunks.length === 1 && first) return first;
  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}
