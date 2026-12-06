import {
  GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS,
  GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS,
  GATEWAY_TERM_OUTPUT_INTERACTIVE_WINDOW_MS,
} from '../terminal-output-batching';

/** 按 pane 记录最近输入与最近 flush 时间，决定 pane 输出合帧的调度延迟。 */
export class CanonicalPanePacing {
  private readonly lastFlushAt = new Map<string, number>();
  private readonly inputAt = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  noteInput(key: string): void {
    const now = this.now();
    while (this.inputAt.size > 0) {
      const oldest = this.inputAt.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      if (
        this.inputAt.size < GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS &&
        now - oldest[1] < GATEWAY_TERM_OUTPUT_INTERACTIVE_WINDOW_MS
      ) {
        break;
      }
      this.inputAt.delete(oldest[0]);
    }
    this.inputAt.delete(key);
    this.inputAt.set(key, now);
  }

  nextDelayMs(key: string): number {
    if (this.isInteractive(key)) return 0;
    const last = this.lastFlushAt.get(key);
    if (last === undefined) return 0;
    const elapsed = this.now() - last;
    if (elapsed >= GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS) {
      this.lastFlushAt.delete(key);
      return 0;
    }
    return GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS - elapsed;
  }

  markFlushed(key: string): void {
    const now = this.now();
    while (this.lastFlushAt.size > 0) {
      const oldest = this.lastFlushAt.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      if (
        this.lastFlushAt.size < GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS &&
        now - oldest[1] < GATEWAY_TERM_OUTPUT_BATCH_DELAY_MS
      ) {
        break;
      }
      this.lastFlushAt.delete(oldest[0]);
    }
    this.lastFlushAt.delete(key);
    this.lastFlushAt.set(key, now);
    while (this.lastFlushAt.size > GATEWAY_TERM_OUTPUT_COOLDOWN_MAX_KEYS) {
      const oldest = this.lastFlushAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastFlushAt.delete(oldest);
    }
  }

  forget(key: string): void {
    this.lastFlushAt.delete(key);
    this.inputAt.delete(key);
  }

  forgetDevice(deviceId: string): void {
    const prefix = `${deviceId}\0`;
    for (const key of this.lastFlushAt.keys()) {
      if (key.startsWith(prefix)) this.lastFlushAt.delete(key);
    }
    for (const key of this.inputAt.keys()) {
      if (key.startsWith(prefix)) this.inputAt.delete(key);
    }
  }

  clear(): void {
    this.lastFlushAt.clear();
    this.inputAt.clear();
  }

  private isInteractive(key: string): boolean {
    const at = this.inputAt.get(key);
    return at !== undefined && this.now() - at < GATEWAY_TERM_OUTPUT_INTERACTIVE_WINDOW_MS;
  }
}
