import { DC_HIGH_WATER_BYTES, DC_LOW_WATER_BYTES } from '@vibeterm/shared/link';
import type { Carrier, CarrierSendResult } from '../../ws/carrier';
import { fanoutMaxPendingBytes } from './channel-fanout';
import {
  FragmentProtocolError,
  type FragmentSizing,
  FrameReassembler,
  fragmentFrame,
  fragmentSizing,
} from './fragmenter';
import { encodeLivenessChunk, parseLivenessChunk } from './liveness';
import type { DataChannelLike } from './native';
import { copyBytes, sendBinary, toUint8Array } from './native';
import { rtcLog } from './rtc-log';

export { DC_HIGH_WATER_BYTES, DC_LOW_WATER_BYTES };
export const DC_PRIORITY_QUEUE_CAP = 16;
export const DC_REGULAR_QUEUE_CAP = 1;

type OutboundFrame = {
  parts: Uint8Array[];
  index: number;
};

export class DataChannelCarrier implements Carrier {
  readonly logContext = { kind: 'webrtc_dc' as const };
  readonly channel: DataChannelLike;
  private readonly reassembler: FrameReassembler;
  private readonly sizing: FragmentSizing;
  private readonly drainCbs: Array<() => void> = [];
  private readonly messageCbs: Array<(bytes: Uint8Array) => void> = [];
  private readonly closeCbs: Array<() => void> = [];
  private readonly pendingFrames: Uint8Array[] = [];
  private readonly priorityQueue: OutboundFrame[] = [];
  private pendingBytes = 0;
  private nextFrameId = 1;
  private closed = false;
  private remainder: OutboundFrame | null = null;
  private queuedRegular: OutboundFrame | null = null;
  private readonly peer: string | undefined;

  constructor(channel: DataChannelLike, opts?: { reassembler?: FrameReassembler; peer?: string }) {
    this.channel = channel;
    this.peer = opts?.peer;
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
    channel.setBufferedAmountLowThreshold(DC_LOW_WATER_BYTES);
    channel.onBufferedAmountLow(() => {
      this.flushOutbound();
      if (this.closed || this.hasPendingWrites()) return;
      for (const cb of this.drainCbs) {
        try {
          cb();
        } catch {
          // drain listener
        }
      }
    });
    channel.onMessage((msg) => {
      if (this.closed) return;
      // node-datachannel 0.33.1 每条二进制消息都 Napi::Buffer::Copy 出独立 Buffer，不复用；
      // 9 字节 liveness 探针只在回调内读完，不留存。与主 ws 路径一样把视图交给下游。
      const bytes = toUint8Array(msg);
      const livenessKind = parseLivenessChunk(bytes);
      if (livenessKind === 'ping') {
        this.sendLiveness('pong');
        return;
      }
      if (livenessKind === 'pong') return;
      let frame: Uint8Array | null;
      try {
        frame = this.reassembler.push(bytes);
      } catch (err) {
        if (err instanceof FragmentProtocolError) {
          this.failClosed();
          return;
        }
        throw err;
      }
      if (!frame) return;
      if (this.messageCbs.length === 0) {
        if (this.pendingBytes + frame.byteLength > fanoutMaxPendingBytes()) {
          rtcLog('buffer overflow', {
            peer: this.peer ?? 'unknown',
            dropped: this.pendingFrames.length + 1,
          });
          this.failClosed();
          return;
        }
        this.pendingFrames.push(frame);
        this.pendingBytes += frame.byteLength;
        return;
      }
      for (const cb of this.messageCbs) {
        try {
          cb(frame);
        } catch {
          // inbound listener
        }
      }
    });
    channel.onClosed(() => {
      this.failClosed();
    });
    channel.onError(() => {
      this.failClosed();
    });
    if (!channel.isOpen()) this.failClosed();
  }

  send(bytes: Uint8Array): CarrierSendResult {
    if (this.closed || !this.channel.isOpen()) return 'closed';
    if (this.remainder || this.channel.bufferedAmount() > DC_HIGH_WATER_BYTES) {
      if (this.queuedRegular) return 'rejected';
      this.queuedRegular = {
        parts: fragmentFrame(this.allocFrameId(), bytes, this.sizing.preferred, this.sizing.max),
        index: 0,
      };
      return 'backpressure';
    }
    const frameId = this.allocFrameId();
    this.remainder = {
      parts: fragmentFrame(frameId, bytes, this.sizing.preferred, this.sizing.max),
      index: 0,
    };
    this.flushOutbound();
    if (this.closed) return 'closed';
    if (this.remainder) return 'sent';
    if (this.channel.bufferedAmount() > DC_HIGH_WATER_BYTES) return 'backpressure';
    return 'sent';
  }

  sendPriority(bytes: Uint8Array): CarrierSendResult {
    if (this.closed || !this.channel.isOpen()) return 'closed';
    if (this.priorityQueue.length >= DC_PRIORITY_QUEUE_CAP) return 'rejected';
    this.priorityQueue.push({
      parts: fragmentFrame(
        this.allocFrameId(),
        copyBytes(bytes),
        this.sizing.preferred,
        this.sizing.max
      ),
      index: 0,
    });
    this.flushOutbound();
    if (this.closed) return 'closed';
    return 'sent';
  }

  hasPendingWrites(): boolean {
    return (
      this.remainder !== null ||
      this.queuedRegular !== null ||
      this.priorityQueue.length > 0 ||
      this.bufferedAmount() > DC_HIGH_WATER_BYTES
    );
  }

  bufferedAmount(): number {
    try {
      return this.channel.bufferedAmount();
    } catch {
      return 0;
    }
  }

  onDrain(cb: () => void): void {
    this.drainCbs.push(cb);
  }

  onMessage(cb: (bytes: Uint8Array) => void): void {
    this.messageCbs.push(cb);
    const queued = this.pendingFrames.splice(0);
    this.pendingBytes = 0;
    for (const frame of queued) {
      try {
        cb(frame);
      } catch {
        // inbound listener
      }
    }
  }

  onClose(cb: () => void): void {
    this.closeCbs.push(cb);
    if (this.closed) cb();
  }

  close(_code: number, _reason: string): void {
    this.failClosed();
    try {
      this.channel.close();
    } catch {
      // already closed
    }
  }

  terminate(): void {
    this.close(1006, 'terminated');
  }

  private sendLiveness(kind: 'ping' | 'pong'): void {
    if (this.closed || !this.channel.isOpen()) return;
    if (this.channel.bufferedAmount() > DC_HIGH_WATER_BYTES) return;
    sendBinary(this.channel, encodeLivenessChunk(kind));
  }

  private allocFrameId(): number {
    const frameId = this.nextFrameId;
    this.nextFrameId = (this.nextFrameId + 1) >>> 0;
    if (this.nextFrameId === 0) this.nextFrameId = 1;
    return frameId;
  }

  private flushOutbound(): void {
    this.flushPriority();
    this.flushRemainder();
    this.flushQueuedRegular();
  }

  private flushPriority(): void {
    while (this.priorityQueue.length > 0 && !this.closed) {
      const frame = this.priorityQueue[0];
      if (!frame) break;
      if (!this.flushFrame(frame, true)) return;
      this.priorityQueue.shift();
    }
  }

  private flushRemainder(): void {
    const remainder = this.remainder;
    if (!remainder || this.closed) return;
    if (!this.flushFrame(remainder, false)) return;
    this.remainder = null;
  }

  private flushQueuedRegular(): void {
    const queued = this.queuedRegular;
    if (!queued || this.closed || this.remainder) return;
    if (!this.flushFrame(queued, true)) return;
    this.queuedRegular = null;
  }

  private flushFrame(frame: OutboundFrame, respectHighWater: boolean): boolean {
    while (frame.index < frame.parts.length) {
      const part = frame.parts[frame.index];
      if (!part) break;
      if (respectHighWater && this.channel.bufferedAmount() > DC_HIGH_WATER_BYTES) return false;
      if (!sendBinary(this.channel, part)) {
        if (!this.channel.isOpen()) {
          this.failClosed();
          return false;
        }
        return false;
      }
      frame.index += 1;
    }
    return true;
  }

  private failClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.remainder = null;
    this.queuedRegular = null;
    this.priorityQueue.length = 0;
    this.reassembler.dispose();
    try {
      this.channel.close();
    } catch {
      // already closed
    }
    for (const cb of this.closeCbs) {
      try {
        cb();
      } catch {
        // close listener
      }
    }
  }
}
