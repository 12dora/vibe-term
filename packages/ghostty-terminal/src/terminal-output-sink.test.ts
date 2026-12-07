import { describe, expect, test } from 'bun:test';
import {
  MAX_PENDING_OUTPUT_BYTES,
  TerminalOutputSink,
  endsWithSynchronizedFrameEnd,
} from './terminal-output-sink';

const BSU = '\x1b[?2026h';
const ESU = '\x1b[?2026l';

// 假内核只模拟 2026：按序列在数据里最后一次出现的位置决定写入后的状态。
function createSink() {
  const written: Array<string | Uint8Array> = [];
  const frames: boolean[] = [];
  let synchronized = false;
  let schedules = 0;
  const sink = new TerminalOutputSink({
    writeVt: (data) => {
      written.push(data);
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
      const begin = text.lastIndexOf(BSU);
      const end = text.lastIndexOf(ESU);
      if (begin >= 0 || end >= 0) synchronized = begin > end;
    },
    input: {
      isAltScreenActive: () => false,
      isSynchronizedOutputActive: () => synchronized,
      invalidateModeCache: () => {},
      applyOutputModeEffects: () => {},
    },
    render: {
      noteOutput: (frameEnded = false) => {
        frames.push(frameEnded);
      },
      schedule: () => {
        schedules += 1;
      },
    },
  });
  return {
    sink,
    written,
    frames,
    get schedules() {
      return schedules;
    },
  };
}

describe('endsWithSynchronizedFrameEnd', () => {
  test('只看末尾字节', () => {
    expect(endsWithSynchronizedFrameEnd(`abc${ESU}`)).toBe(true);
    expect(endsWithSynchronizedFrameEnd(`${ESU}abc`)).toBe(false);
    expect(endsWithSynchronizedFrameEnd(new TextEncoder().encode(`x${ESU}`))).toBe(true);
    expect(endsWithSynchronizedFrameEnd(new TextEncoder().encode('6l'))).toBe(false);
    expect(endsWithSynchronizedFrameEnd('')).toBe(false);
  });

  test('ESU 之后只跟模式开关仍是帧边界，跟了内容就不是', () => {
    expect(endsWithSynchronizedFrameEnd(`a${ESU}\x1b[?25h\x1b[?1004;2004l`)).toBe(true);
    expect(endsWithSynchronizedFrameEnd(`a${ESU}\x1b[H\x1b[J半截`)).toBe(false);
    expect(endsWithSynchronizedFrameEnd(`a${ESU}\x1b[?25`)).toBe(false);
    expect(endsWithSynchronizedFrameEnd(new TextEncoder().encode(`a${ESU}x${ESU}\x1b[?25h`))).toBe(
      true
    );
    expect(endsWithSynchronizedFrameEnd(new TextEncoder().encode(`a${ESU}half`))).toBe(false);
  });

  test('ESU 被拆在两次 write 之间：只在 splitEsu 时按前缀续上', () => {
    expect(endsWithSynchronizedFrameEnd('6l', true)).toBe(true);
    expect(endsWithSynchronizedFrameEnd('?2026l\x1b[?25h', true)).toBe(true);
    expect(endsWithSynchronizedFrameEnd('6lhalf', true)).toBe(false);
    expect(endsWithSynchronizedFrameEnd('6l', false)).toBe(false);
  });
});

describe('TerminalOutputSink 帧结束信号', () => {
  test('普通输出 frameEnded=false', () => {
    const harness = createSink();
    harness.sink.write('hello');
    expect(harness.frames).toEqual([false]);
    expect(harness.schedules).toBe(1);
  });

  test('以 ESU 收尾的输出 frameEnded=true（字符串与字节）', () => {
    const harness = createSink();
    harness.sink.write(`${BSU}frame${ESU}`);
    harness.sink.write(new TextEncoder().encode(`${BSU}frame${ESU}`));
    expect(harness.frames).toEqual([true, true]);
  });

  test('BSU 跨 write 打开、ESU 不在末尾的那次 write 也算帧结束', () => {
    const harness = createSink();
    harness.sink.write(`${BSU}part one`);
    harness.sink.write(`part two${ESU}\x1b[?25h`);
    expect(harness.frames).toEqual([false, true]);
  });

  test('ESU 后粘着下一帧的半截输出：不算帧结束（R3 P1-6）', () => {
    const harness = createSink();
    harness.sink.write(`${BSU}part one`);
    harness.sink.write(`part two${ESU}\x1b[H\x1b[J半截输出`);
    expect(harness.frames).toEqual([false, false]);
  });

  test('一次 write 内 BSU…ESU 后只跟显示光标：算帧结束', () => {
    const harness = createSink();
    harness.sink.write(`${BSU}frame${ESU}\x1b[?25h`);
    expect(harness.frames).toEqual([true]);
  });

  test('帧仍未结束：frameEnded=false 且不调度渲染', () => {
    const harness = createSink();
    harness.sink.write(`${BSU}part one`);
    harness.sink.write('part two');
    expect(harness.frames).toEqual([false, false]);
    expect(harness.schedules).toBe(0);
  });
});

describe('TerminalOutputSink 隐藏期间积压', () => {
  test('挂起期间不解析，恢复时一次性解析拼接结果', () => {
    const harness = createSink();
    harness.sink.setSuspended(true);
    harness.sink.write('a');
    harness.sink.write('b');
    harness.sink.write(`c${ESU}`);
    expect(harness.written).toEqual([]);

    harness.sink.setSuspended(false);

    expect(harness.written).toEqual([`abc${ESU}`]);
    expect(harness.frames).toEqual([true]);
  });

  test('混合字符串与字节时拼成字节；字节块按副本持有', () => {
    const harness = createSink();
    const reused = new TextEncoder().encode('xy');
    harness.sink.setSuspended(true);
    harness.sink.write('ab');
    harness.sink.write(reused);
    reused.fill(0x21);

    harness.sink.setSuspended(false);

    expect(harness.written.length).toBe(1);
    expect(new TextDecoder().decode(harness.written[0] as Uint8Array)).toBe('abxy');
  });

  test('flush 在挂起期间也会解析，之后的写入继续积压', () => {
    const harness = createSink();
    harness.sink.setSuspended(true);
    harness.sink.write('a');
    harness.sink.flush();
    harness.sink.write('b');

    expect(harness.written).toEqual(['a']);
    harness.sink.setSuspended(false);
    expect(harness.written).toEqual(['a', 'b']);
  });

  test('discard 丢弃积压', () => {
    const harness = createSink();
    harness.sink.setSuspended(true);
    harness.sink.write('stale');
    harness.sink.discard();
    harness.sink.setSuspended(false);
    expect(harness.written).toEqual([]);
  });

  test('溢出：丢弃积压、只通知一次，discard 之后重新计数', () => {
    const harness = createSink();
    let overflows = 0;
    harness.sink.onOverflow(() => {
      overflows += 1;
    });
    const half = new Uint8Array(MAX_PENDING_OUTPUT_BYTES / 2);
    harness.sink.setSuspended(true);

    harness.sink.write(half);
    harness.sink.write(half);
    expect(overflows).toBe(0);
    harness.sink.write('x');
    harness.sink.write(half);
    expect(overflows).toBe(1);

    harness.sink.discard();
    harness.sink.write('snapshot');
    harness.sink.setSuspended(false);
    expect(harness.written).toEqual(['snapshot']);

    harness.sink.setSuspended(true);
    harness.sink.write(half);
    harness.sink.write(half);
    harness.sink.write(half);
    expect(overflows).toBe(2);
  });

  test('溢出后的写入在 discard 前一律丢弃', () => {
    const harness = createSink();
    let overflows = 0;
    harness.sink.onOverflow(() => {
      overflows += 1;
    });
    harness.sink.setSuspended(true);
    harness.sink.write(new Uint8Array(MAX_PENDING_OUTPUT_BYTES + 1));
    harness.sink.write('after overflow');
    harness.sink.discard();
    harness.sink.write(new Uint8Array(MAX_PENDING_OUTPUT_BYTES + 1));

    expect(overflows).toBe(2);
    harness.sink.setSuspended(false);
    expect(harness.written).toEqual([]);
  });

  test('字符串按 UTF-8 上界计入积压：码元数不到上限的中文串同样溢出', () => {
    const harness = createSink();
    let overflows = 0;
    harness.sink.onOverflow(() => {
      overflows += 1;
    });
    harness.sink.setSuspended(true);
    const text = '中'.repeat(MAX_PENDING_OUTPUT_BYTES / 2);
    expect(text.length).toBeLessThan(MAX_PENDING_OUTPUT_BYTES);
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(MAX_PENDING_OUTPUT_BYTES);

    harness.sink.write(text);
    expect(overflows).toBe(1);
  });

  test('溢出后切回可见：缺口后的字节不进内核，再催一次重同步；快照落地后恢复', () => {
    const harness = createSink();
    let overflows = 0;
    harness.sink.onOverflow(() => {
      overflows += 1;
    });
    harness.sink.setSuspended(true);
    harness.sink.write(new Uint8Array(MAX_PENDING_OUTPUT_BYTES + 1));
    expect(overflows).toBe(1);

    harness.sink.setSuspended(false);
    expect(overflows).toBe(2);
    harness.sink.write('after gap');
    expect(harness.written).toEqual([]);

    // 快照落地前再次隐藏：之后的字节同样不进内核，也不会悄悄丢失通知
    harness.sink.setSuspended(true);
    harness.sink.write('hidden');
    harness.sink.setSuspended(false);
    expect(harness.written).toEqual([]);
    expect(overflows).toBe(3);

    harness.sink.discard();
    harness.sink.write('snapshot');
    harness.sink.write('live');
    expect(harness.written).toEqual(['snapshot', 'live']);
  });

  test('没有重同步监听者时不丢数据：积压就地解析', () => {
    const harness = createSink();
    const half = new Uint8Array(MAX_PENDING_OUTPUT_BYTES / 2 + 1).fill(0x61);
    harness.sink.setSuspended(true);
    harness.sink.write(half);
    harness.sink.write(half);
    harness.sink.write('tail');
    harness.sink.setSuspended(false);

    const total = harness.written.reduce(
      (sum, chunk) => sum + (typeof chunk === 'string' ? chunk.length : chunk.byteLength),
      0
    );
    expect(total).toBe(half.byteLength * 2 + 4);
  });
});

describe('TerminalOutputSink discard', () => {
  test('BSU 期间 discard（RIS 重同步）不残留 2026 兜底定时器', () => {
    const live = new Set<unknown>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      const handle = realSetTimeout(() => {
        live.delete(handle);
        callback();
      }, ms);
      live.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      live.delete(handle);
      realClearTimeout(handle);
    }) as typeof clearTimeout;
    try {
      const harness = createSink();
      harness.sink.write(`${BSU}frame`);
      expect(live.size).toBe(1);

      harness.sink.discard();

      expect(live.size).toBe(0);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });
});
