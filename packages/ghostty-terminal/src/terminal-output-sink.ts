import { SynchronizedOutputFallback } from './synchronized-output-fallback';
import type { TerminalInputBridge } from './terminal-input-bridge';
import type { TerminalRenderCoordinator } from './terminal-render-coordinator';
import type { TerminalDisposable } from './types';

// 隐藏 pane 待解析输出的上限。一次重同步（快照 + history）重写 ≤ ~2 MiB（TerminalSurface 的
// history 预算 10000 行 × 200 B），取其两倍：隐藏期间落下的快照本身永不溢出，再积压超过
// 一次重写的量时，重新拉快照比解析积压更便宜。
export const MAX_PENDING_OUTPUT_BYTES = 4 * 1024 * 1024;

const ESU = '\x1b[?2026l';
const ESU_BYTES = new TextEncoder().encode(ESU);
const encoder = new TextEncoder();

type OutputChunk = string | Uint8Array;

export type TerminalOutputSinkDeps = {
  writeVt(data: OutputChunk): void;
  input: Pick<
    TerminalInputBridge,
    | 'isAltScreenActive'
    | 'isSynchronizedOutputActive'
    | 'invalidateModeCache'
    | 'reconcileTrackingModes'
    | 'clearMouseTrackingModes'
  >;
  render: Pick<TerminalRenderCoordinator, 'noteOutput' | 'schedule'>;
};

export function endsWithSynchronizedFrameEnd(data: OutputChunk): boolean {
  if (typeof data === 'string') {
    return data.endsWith(ESU);
  }
  const offset = data.byteLength - ESU_BYTES.byteLength;
  if (offset < 0) {
    return false;
  }
  for (let index = 0; index < ESU_BYTES.byteLength; index += 1) {
    if (data[offset + index] !== ESU_BYTES[index]) {
      return false;
    }
  }
  return true;
}

function concatChunks(chunks: readonly OutputChunk[]): OutputChunk {
  if (chunks.length === 1) {
    return chunks[0] as OutputChunk;
  }
  if (chunks.every((chunk) => typeof chunk === 'string')) {
    return chunks.join('');
  }
  const parts = chunks.map((chunk) => (typeof chunk === 'string' ? encoder.encode(chunk) : chunk));
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

// 输出写入路径：VT 解析与解析后的模式纠正 / 渲染调度；渲染挂起（隐藏 pane）期间只攒字节，
// 可见或有人要读写内核状态时一次性解析，超出上限则丢弃并交给宿主走快照重同步。
export class TerminalOutputSink {
  private pending: OutputChunk[] = [];
  private pendingBytes = 0;
  private suspendedState = false;
  private overflowed = false;
  private readonly overflowListeners = new Set<() => void>();
  private readonly syncFallback: SynchronizedOutputFallback;

  constructor(private readonly deps: TerminalOutputSinkDeps) {
    this.syncFallback = new SynchronizedOutputFallback(() => deps.render.schedule());
  }

  get suspended(): boolean {
    return this.suspendedState;
  }

  write(data: OutputChunk): void {
    if (!this.suspendedState) {
      this.parse(data);
      return;
    }
    if (this.overflowed) {
      return;
    }
    const size = typeof data === 'string' ? data.length : data.byteLength;
    if (this.pendingBytes + size > MAX_PENDING_OUTPUT_BYTES) {
      this.dropPending();
      this.overflowed = true;
      for (const listener of this.overflowListeners) {
        listener();
      }
      return;
    }
    // 调用方可能复用字节缓冲（live 规范化走常驻 scratch），挂起期间必须持有副本。
    this.pending.push(typeof data === 'string' ? data : data.slice());
    this.pendingBytes += size;
  }

  setSuspended(suspended: boolean): void {
    if (this.suspendedState === suspended) {
      return;
    }
    this.suspendedState = suspended;
    if (suspended) {
      this.syncFallback.cancel();
      return;
    }
    this.flush();
  }

  // 任何读写内核状态的入口先调这里：挂起期间攒下的字节必须先于该操作落进内核。
  flush(): void {
    if (this.pending.length === 0) {
      return;
    }
    const data = concatChunks(this.pending);
    this.dropPending();
    this.parse(data);
  }

  // RIS 之后旧字节没有意义；溢出状态随之解除，快照重写的字节重新进入缓冲。
  discard(): void {
    this.dropPending();
    this.overflowed = false;
  }

  onOverflow(callback: () => void): TerminalDisposable {
    this.overflowListeners.add(callback);
    return {
      dispose: () => {
        this.overflowListeners.delete(callback);
      },
    };
  }

  dispose(): void {
    this.syncFallback.cancel();
    this.dropPending();
    this.overflowListeners.clear();
  }

  private dropPending(): void {
    this.pending = [];
    this.pendingBytes = 0;
  }

  private parse(data: OutputChunk): void {
    const { input, render } = this.deps;
    // 写入前的 alt-screen / 2026 走模式缓存（上次写入后已填好），写入后立刻作废：
    // 之后的查询都命中新一代缓存，两次写入之间的悬停/滚轮不再重复问 WASM。
    const prevAltScreen = input.isAltScreenActive();
    const prevSynchronized = input.isSynchronizedOutputActive();
    this.deps.writeVt(data);
    input.invalidateModeCache();
    input.reconcileTrackingModes();
    if (prevAltScreen && !input.isAltScreenActive()) {
      input.clearMouseTrackingModes();
    }
    const synchronized = input.isSynchronizedOutputActive();
    render.noteOutput(endsWithSynchronizedFrameEnd(data) || (prevSynchronized && !synchronized));
    // BSU（DECSET 2026）激活期间挂起写触发的渲染：一次原子重绘的字节可能分多个
    // write 到达，rAF 到点就画会把中间态刷上屏（no-flicker TUI 表现为逐行扫描）。
    // ESU 到达的那次 write 会走正常渲染调度；只留低频兜底防应用悬挂。
    if (synchronized) {
      if (!this.suspendedState) {
        this.syncFallback.arm();
      }
      return;
    }
    this.syncFallback.cancel();
    render.schedule();
  }
}
