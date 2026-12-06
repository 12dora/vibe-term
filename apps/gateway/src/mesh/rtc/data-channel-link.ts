import {
  type ByteTransport,
  type ByteTransportStats,
  isCtlStreamFrame,
  isUrgentMuxFrame,
} from '@vibeterm/shared/link';
import { fanoutMaxPendingBytes } from './channel-fanout';
import { DC_HIGH_WATER_BYTES, DC_LOW_WATER_BYTES } from './data-channel-carrier';
import { DcFastPath, closeChannelQuietly } from './data-channel-fast-path';
import { isDcHandshakeWire } from './dc-handshake';
import { beginDcLinkProof, markDcLinkProof, ownDataChannelLink } from './dc-link-proof';
import {
  FragmentProtocolError,
  type FragmentSizing,
  FrameReassembler,
  fragmentFrame,
  fragmentSizing,
} from './fragmenter';
import {
  ChannelLiveness,
  type RtcLivenessClock,
  encodeLivenessChunk,
  parseLivenessChunk,
} from './liveness';
import type { DataChannelLike } from './native';
import { copyBytes, sendBinary, toUint8Array } from './native';
import { exitRtcLogContext, rtcLog } from './rtc-log';
import { logDataChannelClosed } from './rtc-peer-helpers';

export const DC_FLUSH_RETRY_MS = 8;
/** 原生回调返回后仍视作回调栈内的短窗口：send 落在窗口内会被原生层静默吞掉。 */
export const DC_CALLBACK_GUARD_MS = 2;

export type DataChannelLinkOptions = RtcLivenessClock & {
  reassembler?: FrameReassembler;
  peer?: string;
  /** 拨号 attempt id。关闭日志要在 ALS 结束之后还能打出来。 */
  attempt?: string;
  intervalMs?: number;
  timeoutMs?: number;
  liveness?: boolean;
  /** 两端都通告了 peer-rt：从本 Link 的第一条可靠消息起计数，并接受 attachFastChannel。 */
  fastPath?: boolean;
  fastCopyDelayMs?: number;
};

type QueueItem = {
  parts: Uint8Array[];
  index: number;
  /** ctl 流（ping/pong 等）不做 peer-rt 快副本。 */
  fastCopy: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
};

function defaultSetTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return handle;
}

export class DataChannelLink implements ByteTransport {
  readonly channel: DataChannelLike;
  private readonly reassembler: FrameReassembler;
  private readonly sizing: FragmentSizing;
  private readonly dataCbs: Array<(bytes: Uint8Array) => void> = [];
  private readonly closeCbs: Array<(reason?: string) => void> = [];
  private readonly pendingFrames: Uint8Array[] = [];
  private pendingBytes = 0;
  private readonly controlQueue: QueueItem[] = [];
  private readonly dataQueue: QueueItem[] = [];
  private nextFrameId = 1;
  private closed = false;
  private opened: boolean;
  private closeReason = 'closed';
  private liveness: ChannelLiveness | null = null;
  private readonly peer: string | undefined;
  private readonly attempt: string | undefined;
  private readonly nowFn: () => number;
  private readonly startedAt: number;
  private wasOpen = false;
  private provenFlag = false;
  private proofGeneration: number | undefined;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private pendingPing = false;
  private pendingPong = false;
  private flushActive = false;
  private flushAgain = false;
  private flushRetryHandle: unknown = null;
  private callbackGuarded = false;
  private guardHandle: unknown = null;
  private readonly fast: DcFastPath | null;

  constructor(channel: DataChannelLike, opts?: DataChannelLinkOptions) {
    this.channel = channel;
    this.peer = opts?.peer;
    this.attempt = opts?.attempt;
    this.nowFn = opts?.now ?? Date.now;
    this.startedAt = this.nowFn();
    ownDataChannelLink(channel);
    this.setTimeoutFn = opts?.setTimeoutFn ?? defaultSetTimeout;
    this.clearTimeoutFn =
      opts?.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.fast = opts?.fastPath
      ? new DcFastPath({
          peer: this.peer,
          copyDelayMs: opts.fastCopyDelayMs,
          setTimeoutFn: this.setTimeoutFn,
          clearTimeoutFn: this.clearTimeoutFn,
          reliableBuffered: () => channel.bufferedAmount(),
          deliver: (bytes) => this.processInbound(bytes),
          onDesync: () => this.close('fast-path-desync'),
          runCallback: (fn) => this.runChannelCallback(fn),
        })
      : null;
    try {
      this.sizing = fragmentSizing(channel.maxMessageSize());
    } catch (err) {
      try {
        channel.close();
      } catch {
        // already closed
      }
      throw err;
    }
    this.reassembler = opts?.reassembler ?? new FrameReassembler();
    this.opened = channel.isOpen();
    channel.setBufferedAmountLowThreshold(DC_LOW_WATER_BYTES);
    channel.onBufferedAmountLow(() => {
      this.runChannelCallback(() => {});
    });
    channel.onOpen(() => {
      this.runChannelCallback(() => {
        this.opened = true;
      });
    });
    channel.onMessage((msg) => {
      if (this.closed) return;
      this.runChannelCallback(() => {
        if (isDcHandshakeWire(msg)) return;
        const bytes = copyBytes(toUint8Array(msg));
        this.liveness?.noteInbound();
        if (this.fast) this.fast.pushReliable(bytes);
        else this.processInbound(bytes);
      });
    });
    this.bindLifetime(opts);
  }

  private processInbound(bytes: Uint8Array): void {
    if (this.closed) return;
    const livenessKind = parseLivenessChunk(bytes);
    if (livenessKind === 'ping') {
      this.sendLiveness('pong');
      return;
    }
    if (livenessKind === 'pong') {
      this.noteProven();
      return;
    }
    let frame: Uint8Array | null;
    try {
      frame = this.reassembler.push(bytes);
    } catch (err) {
      if (err instanceof FragmentProtocolError) {
        this.finishClose('fragment-protocol');
        closeChannelQuietly(this.channel);
        return;
      }
      throw err;
    }
    if (!frame) return;
    this.dispatchFrame(frame);
  }

  /** 接上 peer-rt；未协商或 Link 已关闭时直接关掉。 */
  attachFastChannel(dc: DataChannelLike): void {
    if (this.fast) this.fast.attach(dc);
    else closeChannelQuietly(dc);
  }

  stats(): ByteTransportStats | null {
    return this.fast?.stats() ?? null;
  }

  get proven(): boolean {
    return this.provenFlag;
  }

  private bindLifetime(opts?: DataChannelLinkOptions): void {
    this.wasOpen = this.channel.isOpen();
    if (this.peer && this.wasOpen) this.proofGeneration = beginDcLinkProof(this.peer);
    this.channel.onClosed(() => {
      exitRtcLogContext(() => this.finishClose('channel-closed', 'remote'));
    });
    this.channel.onError((err) => {
      exitRtcLogContext(() => this.finishClose(err || 'channel-error', 'remote'));
    });
    if (!this.channel.isOpen()) this.finishClose('channel-closed', 'remote');
    if (opts?.liveness === false || this.closed) {
      this.liveness = null;
      return;
    }
    this.liveness = new ChannelLiveness({
      peer: opts?.peer,
      intervalMs: opts?.intervalMs,
      timeoutMs: opts?.timeoutMs,
      now: opts?.now,
      setTimeoutFn: opts?.setTimeoutFn,
      clearTimeoutFn: opts?.clearTimeoutFn,
      sendPing: () => this.sendLiveness('ping'),
      onTimeout: () => this.close('liveness-timeout'),
    });
    this.liveness.start();
  }

  private noteProven(): void {
    if (this.provenFlag) return;
    this.provenFlag = true;
    if (this.peer && this.proofGeneration !== undefined) {
      markDcLinkProof(this.peer, this.proofGeneration);
    }
  }

  send(bytes: Uint8Array): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error(this.closeReason));
    }
    const frameId = this.allocFrameId();
    const parts = fragmentFrame(frameId, copyBytes(bytes), this.sizing.preferred, this.sizing.max);
    const urgent = isUrgentMuxFrame(bytes);
    const fastCopy = !isCtlStreamFrame(bytes);
    return new Promise((resolve, reject) => {
      const item: QueueItem = { parts, index: 0, fastCopy, resolve, reject };
      (urgent ? this.controlQueue : this.dataQueue).push(item);
      this.flush();
    });
  }

  onData(cb: (bytes: Uint8Array) => void): void {
    this.dataCbs.push(cb);
    const queued = this.pendingFrames.splice(0);
    this.pendingBytes = 0;
    for (const frame of queued) cb(frame);
  }

  onClose(cb: (reason?: string) => void): void {
    this.closeCbs.push(cb);
    if (this.closed) cb(this.closeReason);
  }

  close(reason?: string): void {
    this.finishClose(reason ?? 'closed');
    try {
      this.channel.close();
    } catch {
      // already closed
    }
  }

  /** 原生回调栈内不能 send：回调返回 DC_CALLBACK_GUARD_MS 后才放行并 flush，期间入队的数据不丢。 */
  private runChannelCallback(fn: () => void): void {
    if (this.closed) return;
    this.callbackGuarded = true;
    try {
      exitRtcLogContext(fn);
    } finally {
      this.armGuardRelease();
    }
  }

  private armGuardRelease(): void {
    if (this.closed) return;
    if (this.guardHandle != null) this.clearTimeoutFn(this.guardHandle);
    this.guardHandle = this.setTimeoutFn(() => {
      this.guardHandle = null;
      this.callbackGuarded = false;
      this.flush();
    }, DC_CALLBACK_GUARD_MS);
  }

  private flush(): void {
    if (!this.opened || this.closed) return;
    if (this.callbackGuarded) return;
    if (this.flushActive) {
      this.flushAgain = true;
      return;
    }
    this.flushActive = true;
    try {
      do {
        this.flushAgain = false;
        this.flushOnce();
      } while (this.flushAgain && !this.closed);
    } finally {
      this.flushActive = false;
    }
  }

  private flushOnce(): void {
    if (this.pendingPong && this.trySendRaw(encodeLivenessChunk('pong'), true, false)) {
      this.pendingPong = false;
    } else if (this.pendingPong) {
      this.armFlushRetry();
      return;
    }
    if (this.pendingPing && this.trySendRaw(encodeLivenessChunk('ping'), true, false)) {
      this.pendingPing = false;
    } else if (this.pendingPing) {
      this.armFlushRetry();
      return;
    }
    if (!this.flushQueue(this.controlQueue, true)) return;
    this.flushQueue(this.dataQueue, false);
  }

  private flushQueue(queue: QueueItem[], urgent: boolean): boolean {
    while (queue.length > 0) {
      const item = queue[0];
      if (!item) break;
      while (item.index < item.parts.length) {
        if (!urgent && (this.pendingPing || this.pendingPong || this.controlQueue.length > 0)) {
          this.flushAgain = true;
          return true;
        }
        const part = item.parts[item.index];
        if (!part) break;
        if (!this.trySendRaw(part, urgent, item.fastCopy)) {
          this.armFlushRetry();
          return false;
        }
        item.index += 1;
      }
      queue.shift();
      item.resolve();
    }
    return true;
  }

  /**
   * libdatachannel 的 send() 返回 false 只表示「已入队、未立即发出」，消息不会丢；通道已关时抛异常。
   * 所以没抛异常就算已接受。背压只靠发送前的高水位检查 + onBufferedAmountLow / 定时重试。
   */
  private trySendRaw(bytes: Uint8Array, bypassHighWater: boolean, fastCopy: boolean): boolean {
    if (this.closed || !this.opened || !this.channel.isOpen()) return false;
    if (this.callbackGuarded) return false;
    if (!bypassHighWater && this.channel.bufferedAmount() > DC_HIGH_WATER_BYTES) {
      return false;
    }
    try {
      sendBinary(this.channel, bytes);
    } catch {
      const open = this.channel.isOpen();
      this.finishClose(open ? 'send-error' : 'channel-closed', open ? 'local' : 'remote');
      return false;
    }
    this.fast?.noteReliableSent(bytes, fastCopy);
    return true;
  }

  private armFlushRetry(delayMs = DC_FLUSH_RETRY_MS): void {
    if (this.closed) return;
    if (this.flushRetryHandle != null) {
      if (delayMs > 0) return;
      this.clearFlushRetry();
    }
    this.flushRetryHandle = this.setTimeoutFn(() => {
      this.flushRetryHandle = null;
      this.flush();
    }, delayMs);
  }

  private clearGuard(): void {
    if (this.guardHandle == null) return;
    this.clearTimeoutFn(this.guardHandle);
    this.guardHandle = null;
  }

  private clearFlushRetry(): void {
    if (this.flushRetryHandle == null) return;
    this.clearTimeoutFn(this.flushRetryHandle);
    this.flushRetryHandle = null;
  }

  private dispatchFrame(frame: Uint8Array): void {
    if (this.dataCbs.length === 0) {
      if (this.pendingBytes + frame.byteLength > fanoutMaxPendingBytes()) {
        rtcLog('buffer overflow', {
          peer: this.peer ?? 'unknown',
          dropped: this.pendingFrames.length + 1,
        });
        this.close('buffer-overflow');
        return;
      }
      this.pendingFrames.push(frame);
      this.pendingBytes += frame.byteLength;
      return;
    }
    for (const cb of this.dataCbs) cb(frame);
  }

  private sendLiveness(kind: 'ping' | 'pong'): void {
    if (this.closed || !this.opened) return;
    if (kind === 'pong') this.pendingPong = true;
    else this.pendingPing = true;
    this.flush();
  }

  private allocFrameId(): number {
    const frameId = this.nextFrameId;
    this.nextFrameId = (this.nextFrameId + 1) >>> 0;
    if (this.nextFrameId === 0) this.nextFrameId = 1;
    return frameId;
  }

  private finishClose(reason: string, origin: 'local' | 'remote' = 'local'): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.pendingPing = false;
    this.pendingPong = false;
    this.callbackGuarded = false;
    this.clearGuard();
    this.clearFlushRetry();
    this.liveness?.stop();
    this.liveness = null;
    this.reassembler.dispose();
    this.fast?.close();
    if (this.wasOpen) {
      logDataChannelClosed({
        peer: this.peer,
        reason,
        initiator: origin,
        attempt: this.attempt,
        lifetime_ms: Math.max(0, this.nowFn() - this.startedAt),
        proven: this.provenFlag,
      });
    }
    this.settleQueuedSends(reason);
    for (const cb of this.closeCbs) {
      try {
        cb(reason);
      } catch {
        // close listener
      }
    }
  }

  private settleQueuedSends(reason: string): void {
    const pending = this.controlQueue.splice(0).concat(this.dataQueue.splice(0));
    if (pending.length === 0) return;
    // 拆链或本端 stop 时，排队中的 WINDOW/END 调用方往往已经不再 await。
    // resolve 而不是 reject，避免变成 unhandledRejection；其它主动 close(reason) 仍 reject。
    if (reason === 'channel-closed' || reason === 'stopped') {
      for (const item of pending) item.resolve();
      return;
    }
    const err = new Error(reason);
    for (const item of pending) item.reject(err);
  }
}
