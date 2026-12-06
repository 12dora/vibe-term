// per-pane 输出合并：高频小帧逐帧下发时，每帧都要在 WASM 里搬一次缓冲、查一次 alt-screen、
// 排一次渲染，成本按帧数线性增长。因此同一宏任务内到达的帧（一条 WebSocket 消息里的连续帧）
// 在微任务边界合并下发，不引入任何定时器冷却；攒够 flushBytes 或帧以 DEC 2026 结束序列收尾时
// 立即同步下发。
//
// 顺序保证：同一 pane 的字节严格按到达顺序拼接；任何会改变画面基线的事件
//（reset / history / snapshot / rebase / sink 换绑与注销）都要先 flush 再执行。
// 帧字节按引用暂存不复制：每帧的字节来自各自的解码结果，没有跨帧复用的缓冲。
import { endsSynchronizedFrame } from '@vibeterm/shared';
import type { GatewayTerminalData } from './transport';

export const DEFAULT_PANE_OUTPUT_FLUSH_BYTES = 32 * 1024;

export type PaneOutputScheduler = (flush: () => void) => void;

export interface PaneOutputCoalescerOptions {
  flushBytes?: number;
  schedule?: PaneOutputScheduler;
}

interface PaneOutputBuffer {
  deviceId: string;
  paneId: string;
  paneEpoch?: Uint8Array;
  seqStart?: bigint;
  seqEnd?: bigint;
  chunks: Uint8Array[];
  bytes: number;
}

function sameEpoch(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.byteLength !== right.byteLength) return false;
  return left.every((byte, index) => byte === right[index]);
}

function concatChunks(chunks: Uint8Array[], bytes: number): Uint8Array {
  const first = chunks[0];
  if (chunks.length === 1 && first) return first;
  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function toFrame(buffer: PaneOutputBuffer): GatewayTerminalData {
  const frame: GatewayTerminalData = {
    deviceId: buffer.deviceId,
    paneId: buffer.paneId,
    data: concatChunks(buffer.chunks, buffer.bytes),
  };
  if (buffer.paneEpoch) frame.paneEpoch = buffer.paneEpoch;
  if (buffer.seqStart !== undefined) frame.seqStart = buffer.seqStart;
  if (buffer.seqEnd !== undefined) frame.seqEnd = buffer.seqEnd;
  return frame;
}

export class PaneOutputCoalescer {
  private readonly buffers = new Map<string, PaneOutputBuffer>();
  private readonly flushBytes: number;
  private readonly schedule: PaneOutputScheduler;
  private scheduled = false;

  constructor(
    private readonly emit: (key: string, frame: GatewayTerminalData) => void,
    options: PaneOutputCoalescerOptions = {}
  ) {
    this.flushBytes = options.flushBytes ?? DEFAULT_PANE_OUTPUT_FLUSH_BYTES;
    this.schedule = options.schedule ?? ((task) => queueMicrotask(task));
  }

  push(key: string, frame: GatewayTerminalData): void {
    const buffered = this.buffers.get(key);
    // epoch 变化意味着服务端重排了这个 pane 的序列，跨 epoch 的字节不能拼在一起
    if (buffered && !sameEpoch(buffered.paneEpoch, frame.paneEpoch)) {
      this.flush(key);
    }

    const buffer = this.buffers.get(key) ?? this.createBuffer(key, frame);
    // TUI 一帧以 DEC 2026 结束序列收尾：帧完整就立即交给终端，不再吃 trailing 延迟
    const frameEnd = endsSynchronizedFrame(buffer.chunks.at(-1), frame.data);
    buffer.chunks.push(frame.data);
    buffer.bytes += frame.data.byteLength;
    if (frame.seqEnd !== undefined) buffer.seqEnd = frame.seqEnd;

    if (frameEnd || buffer.bytes >= this.flushBytes) {
      this.flush(key);
      return;
    }
    this.ensureScheduled();
  }

  flush(key: string): void {
    const buffer = this.buffers.get(key);
    if (!buffer) return;
    this.buffers.delete(key);
    this.emit(key, toFrame(buffer));
  }

  flushAll(): void {
    for (const key of [...this.buffers.keys()]) {
      this.flush(key);
    }
  }

  discardMatching(predicate: (key: string) => boolean): void {
    for (const key of [...this.buffers.keys()]) {
      if (predicate(key)) this.buffers.delete(key);
    }
  }

  discardAll(): void {
    this.buffers.clear();
  }

  private createBuffer(key: string, frame: GatewayTerminalData): PaneOutputBuffer {
    const buffer: PaneOutputBuffer = {
      deviceId: frame.deviceId,
      paneId: frame.paneId,
      chunks: [],
      bytes: 0,
    };
    if (frame.paneEpoch) buffer.paneEpoch = frame.paneEpoch;
    if (frame.seqStart !== undefined) buffer.seqStart = frame.seqStart;
    this.buffers.set(key, buffer);
    return buffer;
  }

  private ensureScheduled(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => {
      this.scheduled = false;
      this.flushAll();
    });
  }
}
