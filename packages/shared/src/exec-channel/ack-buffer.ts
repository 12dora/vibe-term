export type AckEntry = { start: number; bytes: Uint8Array };

type PartialAckHandler = (entry: AckEntry, ackedOffset: number) => AckEntry;

const COMPACT_THRESHOLD = 256;
const RELEASED = new Uint8Array(0);

export class AckBuffer {
  private entries: AckEntry[] = [];
  private head = 0;
  private sentOffset = 0;
  private ackedOffset = 0;

  constructor(private readonly onPartialAck?: PartialAckHandler) {}

  get sent(): number {
    return this.sentOffset;
  }

  get acked(): number {
    return this.ackedOffset;
  }

  get unacked(): number {
    return this.sentOffset - this.ackedOffset;
  }

  get headIndex(): number {
    return this.head;
  }

  get length(): number {
    return this.entries.length;
  }

  at(index: number): AckEntry {
    return this.entries[index] as AckEntry;
  }

  append(bytes: Uint8Array): number {
    this.entries.push({ start: this.sentOffset, bytes });
    this.sentOffset += bytes.byteLength;
    return this.sentOffset;
  }

  isInUnackedRange(offset: number): boolean {
    return Number.isSafeInteger(offset) && offset >= this.ackedOffset && offset <= this.sentOffset;
  }

  ack(offset: number): boolean {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.sentOffset) return false;
    if (offset <= this.ackedOffset) return true;
    this.ackedOffset = offset;
    this.dropAcked();
    return true;
  }

  private dropAcked(): void {
    while (this.head < this.entries.length) {
      const entry = this.entries[this.head] as AckEntry;
      if (entry.start + entry.bytes.byteLength > this.ackedOffset) break;
      entry.bytes = RELEASED;
      this.head += 1;
    }
    if (this.head < this.entries.length && this.onPartialAck) {
      this.entries[this.head] = this.onPartialAck(
        this.entries[this.head] as AckEntry,
        this.ackedOffset
      );
    }
    if (this.head >= COMPACT_THRESHOLD && this.head * 2 >= this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }
}
