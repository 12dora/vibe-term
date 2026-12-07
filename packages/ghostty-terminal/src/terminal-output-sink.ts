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
    | 'applyOutputModeEffects'
  >;
  render: Pick<TerminalRenderCoordinator, 'noteOutput' | 'schedule'>;
};

const ESC_CODE = 0x1b;

function codeAt(data: OutputChunk, index: number): number {
  return typeof data === 'string' ? data.charCodeAt(index) : (data[index] as number);
}

function lengthOf(data: OutputChunk): number {
  return typeof data === 'string' ? data.length : data.byteLength;
}

function matchesEsuAt(data: OutputChunk, offset: number, from = 0): boolean {
  for (let index = from; index < ESU_BYTES.byteLength; index += 1) {
    if (codeAt(data, offset + index - from) !== ESU_BYTES[index]) {
      return false;
    }
  }
  return true;
}

// ESU 之后只允许跟 DEC 私有模式开关（如 `CSI ? 25 h` 显示光标）：它们不画东西。
// 文本、清屏、光标定位等都说明下一帧已经开始写，这次 write 不是帧边界。
function isModeOnlyTail(data: OutputChunk, start: number): boolean {
  const length = lengthOf(data);
  let index = start;
  while (index < length) {
    if (
      codeAt(data, index) !== ESC_CODE ||
      codeAt(data, index + 1) !== 0x5b ||
      codeAt(data, index + 2) !== 0x3f
    ) {
      return false;
    }
    index += 3;
    const paramsStart = index;
    for (;;) {
      const code = codeAt(data, index);
      if ((code >= 0x30 && code <= 0x39) || code === 0x3b) {
        index += 1;
        continue;
      }
      break;
    }
    const final = codeAt(data, index);
    if (index === paramsStart || (final !== 0x68 && final !== 0x6c)) {
      return false;
    }
    index += 1;
  }
  return true;
}

function lastEsuIndex(data: OutputChunk): number {
  if (typeof data === 'string') {
    return data.lastIndexOf(ESU);
  }
  let offset = data.byteLength - ESU_BYTES.byteLength;
  while (offset >= 0) {
    offset = data.lastIndexOf(ESC_CODE, offset);
    if (offset < 0 || matchesEsuAt(data, offset)) {
      return offset;
    }
    offset -= 1;
  }
  return -1;
}

// 这次 write 是否停在一个真实的 ESU 边界上：最后一个 ESU 之后没有新帧的内容。
// splitEsu：写入前 2026 开着、写入后关了，ESU 的前半截在上一次 write 里。
export function endsWithSynchronizedFrameEnd(data: OutputChunk, splitEsu = false): boolean {
  const length = lengthOf(data);
  const esuAt = lastEsuIndex(data);
  if (esuAt >= 0) {
    return isModeOnlyTail(data, esuAt + ESU_BYTES.byteLength);
  }
  if (!splitEsu) {
    return false;
  }
  for (let from = 1; from < ESU_BYTES.byteLength; from += 1) {
    const suffix = ESU_BYTES.byteLength - from;
    if (suffix <= length && matchesEsuAt(data, 0, from)) {
      return isModeOnlyTail(data, suffix);
    }
  }
  return false;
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
    // 溢出后内核缺了一段输出：缺口之后的字节不论可见与否都不能再进内核，直到重同步的 RIS（discard）。
    if (this.overflowed) {
      return;
    }
    if (!this.suspendedState) {
      this.parse(data);
      return;
    }
    // 字符串按 UTF-8 上界估算（每个 UTF-16 码元至多 3 字节）：内核解析的是编码后的字节
    const size = typeof data === 'string' ? data.length * 3 : data.byteLength;
    if (this.pendingBytes + size > MAX_PENDING_OUTPUT_BYTES) {
      this.overflow(data);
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
    if (this.overflowed) {
      // 重同步还没落地就切回可见：再催一次（宿主按同一原因去重），画面停在缺口前直到快照到达
      this.notifyOverflow();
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

  // RIS 之后旧字节与 2026 兜底都没有意义；溢出状态随之解除，快照重写的字节重新进入缓冲。
  discard(): void {
    this.syncFallback.cancel();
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

  // 没有人能做快照重同步时丢字节就是永久丢数据：宁可把积压就地解析掉。
  private overflow(data: OutputChunk): void {
    if (this.overflowListeners.size === 0) {
      this.flush();
      this.parse(data);
      return;
    }
    this.dropPending();
    this.overflowed = true;
    this.notifyOverflow();
  }

  private notifyOverflow(): void {
    for (const listener of [...this.overflowListeners]) {
      listener();
    }
  }

  private dropPending(): void {
    this.pending = [];
    this.pendingBytes = 0;
  }

  private parse(data: OutputChunk): void {
    const { input, render } = this.deps;
    // 写入前的 2026 走模式缓存（上次写入后已填好），写入后立刻作废：
    // 之后的查询都命中新一代缓存，两次写入之间的悬停/滚轮不再重复问 WASM。
    const prevSynchronized = input.isSynchronizedOutputActive();
    this.deps.writeVt(data);
    input.invalidateModeCache();
    input.applyOutputModeEffects(data);
    const synchronized = input.isSynchronizedOutputActive();
    render.noteOutput(!synchronized && endsWithSynchronizedFrameEnd(data, prevSynchronized));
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
