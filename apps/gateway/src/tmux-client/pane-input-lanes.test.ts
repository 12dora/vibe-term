import { describe, expect, test } from 'bun:test';
import { splitMouseSequences } from './mouse-sequence';
import { PaneInputPacer } from './pane-input-pacer';
import { TestClock } from './pane-input-test-helpers';

const encode = (text: string) => new TextEncoder().encode(text);
const mouse = (button = 64, col = 1, end = 'M') => `\x1b[<${button};${col};1${end}`;

function setup() {
  const clock = new TestClock();
  const writes: Array<{ pane: string; text: string; at: number }> = [];
  const pacer = new PaneInputPacer(
    (pane, bytes) => {
      writes.push({ pane, text: new TextDecoder().decode(bytes), at: clock.now() });
    },
    clock,
    undefined,
    undefined,
    { outputGate: true }
  );
  const send = (text: string, pane = '%1') => pacer.sendInputBytes(pane, encode(text));
  const output = (pane = '%1') => pacer.onOutput(pane, encode('redraw'));
  return { clock, writes, pacer, send, output };
}

describe('keyboard lane and wheel lane', () => {
  test('keyboard input overtakes queued wheels at the next write opportunity; wheel order and count are kept', () => {
    const { send, writes, clock, output } = setup();
    const events = [mouse(64, 1), mouse(64, 2), mouse(65, 3)];
    send(events.join(''));
    send('paste\n');
    send(mouse(64, 4));
    send('more');
    expect(writes.map((item) => item.text)).toEqual([events[0], 'paste\n', 'more']);
    clock.tick(8);
    output();
    clock.tick(3);
    expect(writes.at(-1)?.text).toBe(events[1]);
    clock.tick(8);
    output();
    clock.tick(3);
    clock.tick(8);
    output();
    clock.tick(3);
    expect(writes.map((item) => item.text)).toEqual([
      events[0],
      'paste\n',
      'more',
      events[1],
      events[2],
      mouse(64, 4),
    ]);
    clock.tick(1000);
    expect(writes).toHaveLength(6);
  });
  test('a keyboard item waits only for the in-flight wheel write, then precedes the remaining wheels', () => {
    const clock = new TestClock();
    const writes: string[] = [];
    const acks: Array<() => void> = [];
    const pacer = new PaneInputPacer((_pane, bytes, onAck, submission) => {
      submission.submitted = true;
      writes.push(new TextDecoder().decode(bytes));
      return new Promise<void>((resolve) => {
        acks.push(() => {
          onAck();
          resolve();
        });
      });
    }, clock);
    pacer.sendInputBytes('%1', encode(mouse(64, 1) + mouse(64, 2) + mouse(64, 3)));
    pacer.sendInputBytes('%1', encode('key'));
    expect(writes).toEqual([mouse(64, 1)]);
    acks[0]?.();
    expect(writes).toEqual([mouse(64, 1), 'key', mouse(64, 2)]);
    acks[1]?.();
    expect(writes).toEqual([mouse(64, 1), 'key', mouse(64, 2)]);
    acks[2]?.();
    expect(writes).toEqual([mouse(64, 1), 'key', mouse(64, 2), mouse(64, 3)]);
    pacer.dispose();
  });
  test('every wheel is delivered once in order and each pty write carries one sequence', () => {
    const clock = new TestClock();
    const writes: string[] = [];
    const pacer = new PaneInputPacer((_pane, bytes) => {
      writes.push(new TextDecoder().decode(bytes));
    }, clock);
    const wheels = Array.from({ length: 50 }, (_, index) => mouse(index % 2 ? 65 : 64, index + 1));
    pacer.sendInputBytes('%1', encode(wheels.join('')));
    pacer.sendInputBytes('%1', encode('typed'));
    pacer.sendInputBytes('%1', encode(wheels.slice(0, 10).join('')));
    expect(writes.filter((text) => text.startsWith('\x1b[<'))).toEqual([
      ...wheels,
      ...wheels.slice(0, 10),
    ]);
    expect(writes).toContain('typed');
    for (const text of writes) {
      expect(splitMouseSequences(encode(text))?.length ?? 1).toBe(1);
    }
    pacer.dispose();
  });
  test('mixed mouse and text is one regular input payload that does not wait for wheels', () => {
    const { send, writes, clock } = setup();
    send(mouse().repeat(2));
    const mixed = `${mouse()}abc${mouse(65)}`;
    send(mixed);
    expect(writes.map((item) => item.text)).toEqual([mouse(), mixed]);
    clock.tick(60);
    expect(writes.map((item) => item.text)).toEqual([mouse(), mixed, mouse()]);
  });
});
