import { AckBuffer, type AckEntry } from './ack-buffer';
import { EC_CHUNK_BYTES } from './constants';

export class StdinOutbox {
  private readonly buffer = new AckBuffer(trimPartialPiece);

  get sent(): number {
    return this.buffer.sent;
  }

  get acked(): number {
    return this.buffer.acked;
  }

  get unacked(): number {
    return this.buffer.unacked;
  }

  push(bytes: Uint8Array): number {
    if (bytes.byteLength === 0) return this.buffer.sent;
    return this.buffer.append(bytes);
  }

  ack(offset: number): boolean {
    return this.buffer.ack(offset);
  }

  pendingFrom(offset: number): Uint8Array[] | null {
    if (!this.buffer.isInUnackedRange(offset)) return null;
    const out: Uint8Array[] = [];
    for (let i = this.buffer.headIndex; i < this.buffer.length; i += 1) {
      const piece = this.buffer.at(i);
      const skip = Math.max(0, offset - piece.start);
      if (skip >= piece.bytes.byteLength) continue;
      appendChunks(out, piece.bytes.subarray(skip));
    }
    return out;
  }
}

function trimPartialPiece(piece: AckEntry, ackedOffset: number): AckEntry {
  const skip = ackedOffset - piece.start;
  if (skip <= 0) return piece;
  return { start: ackedOffset, bytes: piece.bytes.subarray(skip) };
}

function appendChunks(out: Uint8Array[], bytes: Uint8Array): void {
  for (let pos = 0; pos < bytes.byteLength; pos += EC_CHUNK_BYTES) {
    out.push(bytes.subarray(pos, Math.min(pos + EC_CHUNK_BYTES, bytes.byteLength)));
  }
}
