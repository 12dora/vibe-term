import { describe, expect, it } from 'bun:test';
import { encodeFrame, peekFrameHeader } from './codec';
import { createBytePipe } from './in-memory-link';
import { LinkMux } from './mux';
import {
  SecureChannelLink,
  deriveSecureChannelKeys,
  secureChannelDirections,
} from './secure-channel-link';
import { byteTransportFromStream } from './stream-transport';
import { type ByteTransport, CTL_STREAM_ID, FrameOp, type LinkStream } from './types';

const keys = deriveSecureChannelKeys(
  new Uint8Array(32).fill(0x11),
  new Uint8Array(32).fill(0x22),
  new Uint8Array(16).fill(0x33),
  new Uint8Array(16).fill(0x44)
);

const KB = 1024;
const MB = 1024 * KB;

function dataFrame(streamId: number, tag: number, size = 512 * 1024): Uint8Array {
  const payload = new Uint8Array(size).fill(tag);
  return encodeFrame({ streamId, op: FrameOp.DATA, payload });
}

function ctlPing(tag: number): Uint8Array {
  return encodeFrame({ streamId: CTL_STREAM_ID, op: FrameOp.DATA, payload: new Uint8Array([tag]) });
}

/** 发送端内层：可控 writable 的 flow，记录交出的线帧及其通道。 */
function flowInner() {
  const [rawA, rawB] = createBytePipe();
  const handed: Array<{ urgent: boolean; streamId: number }> = [];
  let writable = true;
  const waiters: Array<() => void> = [];
  const hand = (bytes: Uint8Array, urgent: boolean) => {
    handed.push({ urgent, streamId: peekFrameHeader(bytes)?.streamId ?? -1 });
    return Promise.resolve(rawA.send(bytes));
  };
  const inner: ByteTransport = {
    send: (bytes) => hand(bytes, false),
    onData: (cb) => rawA.onData(cb),
    onClose: (cb) => rawA.onClose(cb),
    close: (reason) => rawA.close(reason),
    flow: {
      writable: () => writable,
      onWritable: (cb) => {
        waiters.push(cb);
      },
      sendUrgent: (bytes) => hand(bytes, true),
    },
  };
  const setWritable = (value: boolean) => {
    writable = value;
    if (value) for (const cb of waiters.splice(0)) cb();
  };
  return { inner, peer: rawB, handed, setWritable };
}

function acceptor(inner: ByteTransport): SecureChannelLink {
  return new SecureChannelLink(inner, {
    sendKey: keys.recvKey,
    recvKey: keys.sendKey,
    ...secureChannelDirections('acceptor'),
  });
}

function receiver(peer: ByteTransport): Uint8Array[] {
  const sc = acceptor(peer);
  const got: Uint8Array[] = [];
  sc.onData((bytes) => got.push(bytes.slice()));
  return got;
}

function sender(inner: ByteTransport): SecureChannelLink {
  return new SecureChannelLink(inner, { ...keys, ...secureChannelDirections('initiator') });
}

function delayed(inner: ByteTransport, delayMs: number): ByteTransport {
  if (delayMs === 0) return inner;
  return {
    send: (bytes) => void setTimeout(() => inner.send(bytes), delayMs),
    onData: (cb) => inner.onData(cb),
    onClose: (cb) => inner.onClose(cb),
    close: (reason) => inner.close(reason),
  };
}

/** 中转载体：一条 hub mux 流的两端，可选单向时延。 */
async function relayStreams(window: number, delayMs = 0): Promise<[LinkStream, LinkStream]> {
  const [rawA, rawB] = createBytePipe();
  const hubA = new LinkMux(delayed(rawA, delayMs), { role: 'initiator', streamWindow: window });
  const hubB = new LinkMux(delayed(rawB, delayMs), { role: 'acceptor', streamWindow: window });
  const incoming = new Promise<LinkStream>((resolve) => hubB.onStream(resolve));
  const a = await hubA.openStream(new Uint8Array([1]));
  return [a, await incoming];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i += 1) await tick();
  expect(cond()).toBe(true);
}

describe('SecureChannelLink urgent priority', () => {
  it('hands a ctl frame submitted after 4 MiB of queued data to the socket before the rest', async () => {
    const { inner, peer, handed, setWritable } = flowInner();
    const got = receiver(peer);
    const sc = sender(inner);
    setWritable(false);
    const data = Array.from({ length: 8 }, (_, i) => sc.send(dataFrame(1 + (i % 2) * 2, i + 1)));
    await tick();
    expect(handed).toEqual([]);
    const ping = sc.send(ctlPing(0xaa));
    await ping;
    expect(handed).toEqual([{ urgent: true, streamId: CTL_STREAM_ID }]);
    setWritable(true);
    await Promise.all(data);
    expect(handed.map((h) => h.streamId)).toEqual([0, 1, 3, 1, 3, 1, 3, 1, 3]);
    await until(() => got.length === 9);
    expect(got.map((frame) => peekFrameHeader(frame)?.streamId)).toEqual([
      0, 1, 3, 1, 3, 1, 3, 1, 3,
    ]);
    expect(got.slice(1).map((frame) => frame[10])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(got.slice(1).every((frame) => frame.byteLength === 10 + 512 * 1024)).toBe(true);
    expect(got[0]?.[10]).toBe(0xaa);
    sc.close();
  });

  it('WINDOW / RST / END jump queued data and keep their own relative order', async () => {
    const { inner, peer, setWritable } = flowInner();
    const got = receiver(peer);
    const sc = sender(inner);
    setWritable(false);
    const pending = [
      sc.send(dataFrame(1, 1, 1024)),
      sc.send(dataFrame(1, 2, 1024)),
      sc.send(encodeFrame({ streamId: 5, op: FrameOp.WINDOW, payload: new Uint8Array(4) })),
      sc.send(encodeFrame({ streamId: 7, op: FrameOp.RST })),
      sc.send(encodeFrame({ streamId: 9, op: FrameOp.END })),
    ];
    await tick();
    setWritable(true);
    await Promise.all(pending);
    await until(() => got.length === 5);
    expect(got.map((frame) => peekFrameHeader(frame)?.op)).toEqual([
      FrameOp.WINDOW,
      FrameOp.RST,
      FrameOp.END,
      FrameOp.DATA,
      FrameOp.DATA,
    ]);
    expect(got.slice(3).map((frame) => frame[10])).toEqual([1, 2]);
    sc.close();
  });

  it('without inner flow, urgent frames still overtake data waiting in the plaintext queue', async () => {
    const [rawA, rawB] = createBytePipe();
    const releases: Array<() => void> = [];
    const order: number[] = [];
    const inner: ByteTransport = {
      send(bytes) {
        order.push(peekFrameHeader(bytes)?.streamId ?? -1);
        rawA.send(bytes);
        return new Promise<void>((resolve) => releases.push(resolve));
      },
      onData: (cb) => rawA.onData(cb),
      onClose: (cb) => rawA.onClose(cb),
      close: (reason) => rawA.close(reason),
    };
    const got = receiver(rawB);
    const sc = sender(inner);
    const pending = [1, 2, 3].map((i) => sc.send(dataFrame(1, i, 256 * 1024)));
    await until(() => releases.length === 1);
    pending.push(sc.send(ctlPing(1)));
    while (order.length < 4) {
      await until(() => releases.length > 0);
      releases.shift()?.();
      await tick();
    }
    releases.shift()?.();
    await Promise.all(pending);
    expect(order).toEqual([1, 0, 1, 1]);
    await until(() => got.length === 4);
    expect(got.map((frame) => frame[10])).toEqual([1, 1, 2, 3]);
    sc.close();
  });

  it('close rejects queued items that were never handed over', async () => {
    const { inner, handed, setWritable } = flowInner();
    const sc = sender(inner);
    setWritable(false);
    const pending = [1, 2, 3].map((i) => sc.send(dataFrame(1, i, 1024)));
    await tick();
    sc.close('bye');
    for (const p of pending) await expect(p).rejects.toMatchObject({ code: 'closed' });
    expect(handed).toEqual([]);
    await expect(sc.send(ctlPing(1))).rejects.toMatchObject({ code: 'closed' });
  });

  it('hands data over one frame per writable window', async () => {
    const { inner, handed, setWritable } = flowInner();
    const sc = sender(inner);
    const handOver = inner.send;
    inner.send = (bytes) => {
      const result = handOver(bytes);
      setWritable(false);
      return result;
    };
    const pending = Array.from({ length: 4 }, (_, i) => sc.send(dataFrame(1, i, MB / 2)));
    await until(() => handed.length === 1);
    await tick();
    expect(handed.length).toBe(1);
    for (let i = 2; i <= 4; i += 1) {
      setWritable(true);
      await until(() => handed.length === i);
    }
    await Promise.all(pending);
    sc.close();
  });
});

describe('relay carrier urgent priority', () => {
  it('writes an urgent frame ahead of queued data without waiting for normal credit', async () => {
    const [hubA, hubB] = await relayStreams(256 * KB);
    const sc = sender(byteTransportFromStream(hubA));
    const done: number[] = [];
    const data = [1, 2, 3, 4, 5, 6].map((i) =>
      sc.send(dataFrame(1, i, 64 * KB)).then(() => void done.push(i))
    );
    await until(() => done.length === 3);
    const ping = await Promise.race([sc.send(ctlPing(0xaa)).then(() => 'sent'), sleep(200)]);
    expect(ping).toBe('sent');
    expect(done).toEqual([1, 2, 3]);
    const got = receiver(byteTransportFromStream(hubB));
    await Promise.all(data);
    await until(() => got.length === 7);
    expect(got.map((frame) => peekFrameHeader(frame)?.streamId)).toEqual([1, 1, 1, 0, 1, 1, 1]);
    expect(got.filter((_, i) => i !== 3).map((frame) => frame[10])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(got[3]?.[10]).toBe(0xaa);
    sc.close();
  });

  it('a mux ctl round trip completes while the relay carrier is still draining a large write', async () => {
    const oneWayMs = 40;
    const total = 8 * MB;
    const [hubA, hubB] = await relayStreams(MB, oneWayMs);
    const muxA = new LinkMux(sender(byteTransportFromStream(hubA)), { role: 'initiator' });
    const muxB = new LinkMux(acceptor(byteTransportFromStream(hubB)), { role: 'acceptor' });
    muxB.ctl.onMessage((msg) => muxB.ctl.send(msg));
    const incoming = new Promise<LinkStream>((resolve) => muxB.onStream(resolve));
    const out = await muxA.openStream(new Uint8Array([1]));
    const inn = await incoming;
    let received = 0;
    const drained = (async () => {
      const reader = inn.readable.getReader();
      while (received < total) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.bytes.byteLength;
      }
    })();
    const write = out.write(new Uint8Array(total).fill(7));
    await sleep(10);
    const pong = new Promise<number>((resolve) =>
      muxA.ctl.onMessage(() => resolve(performance.now()))
    );
    const sentAt = performance.now();
    muxA.ctl.send(new Uint8Array([0xaa]));
    const rtt = (await pong) - sentAt;
    const receivedAtPong = received;
    await Promise.all([write, drained]);
    // 修复前 ping 要多等一个 hub 信用往返（≥ 4 × 单程）；阈值留足负载余量又能区分两者
    expect(rtt).toBeLessThan(3.5 * oneWayMs);
    expect(receivedAtPong).toBeLessThan(total);
    expect(received).toBe(total);
    muxA.close();
    muxB.close();
  });
});
