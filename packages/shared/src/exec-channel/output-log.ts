import { AckBuffer } from './ack-buffer';

export class OutputLog {
  private readonly buffer = new AckBuffer();

  get sent(): number {
    return this.buffer.sent;
  }

  get acked(): number {
    return this.buffer.acked;
  }

  get unacked(): number {
    return this.buffer.unacked;
  }

  append(frameBytes: Uint8Array): number {
    return this.buffer.append(frameBytes);
  }

  sliceFrom(offset: number): Uint8Array[] | null {
    if (!this.buffer.isInUnackedRange(offset)) return null;
    if (offset === this.buffer.sent) return [];
    const index = this.indexOfStart(offset);
    if (index < 0) return null;
    const out: Uint8Array[] = [];
    for (let i = index; i < this.buffer.length; i += 1) {
      out.push(this.buffer.at(i).bytes);
    }
    return out;
  }

  ack(offset: number): boolean {
    return this.buffer.ack(offset);
  }

  private indexOfStart(offset: number): number {
    let low = this.buffer.headIndex;
    let high = this.buffer.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const start = this.buffer.at(mid).start;
      if (start === offset) return mid;
      if (start < offset) low = mid + 1;
      else high = mid - 1;
    }
    return -1;
  }
}
