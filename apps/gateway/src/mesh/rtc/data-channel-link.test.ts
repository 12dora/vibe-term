import { describe, expect, test } from 'bun:test';
import {
  CTL_STREAM_ID,
  FAST_COPY_MAX_BYTES,
  FrameOp,
  LinkMux,
  encodeFastCopy,
  encodeFrame,
  encodeWindowPayload,
} from '@vibeterm/shared/link';
import { FANOUT_MAX_PENDING_BYTES, fanoutDataChannel } from './channel-fanout';
import { DC_HIGH_WATER_BYTES } from './data-channel-carrier';
import { fastPathCoolingFor, resetFastPathDesyncForTest } from './data-channel-fast-path';
import { DC_FLUSH_RETRY_MS, DataChannelLink } from './data-channel-link';
import {
  FRAGMENT_HEADER_SIZE,
  FRAGMENT_SEND_PAYLOAD_SIZE,
  MAX_REASSEMBLED_FRAME_BYTES,
  fragmentFrame,
} from './fragmenter';
import { parseLivenessChunk } from './liveness';
import { bindChannelDiagnostics } from './rtc-peer-helpers';
import { FakeClock, pairDataChannels } from './test-fakes';

function muxOpFromChunk(chunk: Uint8Array): number | undefined {
  if (chunk.byteLength < FRAGMENT_HEADER_SIZE + 5) return undefined;
  return chunk[FRAGMENT_HEADER_SIZE + 4];
}

function livenessOpts(clock: FakeClock, peer = 'peer-b') {
  return {
    peer,
    intervalMs: 30,
    timeoutMs: 100,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  };
}

describe('DataChannelLink', () => {
  test('is a ByteTransport that round-trips fragmented payloads', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    const got = new Promise<Uint8Array>((resolve) => right.onData(resolve));
    const payload = new Uint8Array(FRAGMENT_SEND_PAYLOAD_SIZE + 4).fill(11);
    left.send(payload);
    expect(await got).toEqual(payload);
    expect(a.sent.map((part) => part.byteLength)).toEqual([16 * 1024, FRAGMENT_HEADER_SIZE + 4]);
  });

  test('carries LinkMux streams', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new LinkMux(new DataChannelLink(a), { role: 'initiator' });
    const right = new LinkMux(new DataChannelLink(b), { role: 'acceptor' });
    const incoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      right.onStream(resolve)
    );
    const open = new TextEncoder().encode('{"type":"http"}');
    const out = await left.openStream(open);
    const inn = await incoming;
    expect(inn.openPayload).toEqual(open);
    const read = inn.readable.getReader();
    await out.write(new Uint8Array([1, 2, 3]));
    const chunk = await read.read();
    expect(chunk.value?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    out.end();
    inn.end();
  });

  test('close notifies the peer transport', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a);
    const right = new DataChannelLink(b);
    const closed = new Promise<string | undefined>((resolve) => right.onClose(resolve));
    left.close('bye');
    expect(await closed).toBe('channel-closed');
  });

  test('send Promise waits while the channel is above the high-water mark', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    const got = new Promise<Uint8Array>((resolve) => right.onData(resolve));
    a.buffered = DC_HIGH_WATER_BYTES + 1;
    const payload = new Uint8Array(FRAGMENT_SEND_PAYLOAD_SIZE + 4).fill(11);
    let resolved = false;
    const sent = left.send(payload).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(a.sent).toHaveLength(0);
    a.buffered = 0;
    a.emitLow();
    await sent;
    expect(resolved).toBe(true);
    expect(await got).toEqual(payload);
  });

  test('closing rejects queued send Promises', async () => {
    const [a] = pairDataChannels('peer');
    const left = new DataChannelLink(a);
    a.buffered = DC_HIGH_WATER_BYTES + 1;
    const pending = left.send(
      encodeFrame({ streamId: 1, op: FrameOp.DATA, payload: new Uint8Array([1, 2, 3]) })
    );
    left.close('bye');
    await expect(pending).rejects.toBeInstanceOf(Error);
  });

  test('underlying channel-closed resolves queued sends without unhandled rejection', async () => {
    const [a] = pairDataChannels('peer');
    const left = new DataChannelLink(a);
    a.buffered = DC_HIGH_WATER_BYTES + 1;
    const pending = left.send(
      encodeFrame({ streamId: 1, op: FrameOp.DATA, payload: new Uint8Array([1, 2, 3]) })
    );
    const unhandled = await collectUnhandled(async () => {
      a.close();
      await expect(pending).resolves.toBeUndefined();
    });
    expect(unhandled).toEqual([]);
  });

  test('unawaited LinkMux end then channel close is not an unhandled rejection', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new LinkMux(new DataChannelLink(a), { role: 'initiator' });
    const right = new LinkMux(new DataChannelLink(b), { role: 'acceptor' });
    const incoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      right.onStream(resolve)
    );
    const out = await left.openStream(new Uint8Array([1]));
    const inn = await incoming;
    const read = inn.readable.getReader();
    await out.write(new Uint8Array([1, 2, 3]));
    expect((await read.read()).value?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    out.end();
    inn.end();
    const unhandled = await collectUnhandled(async () => {
      a.close();
      b.close();
    });
    expect(unhandled).toEqual([]);
  });

  test('frames that arrive before onData are delivered in order', async () => {
    const [a, b] = pairDataChannels('peer');
    const fanB = fanoutDataChannel(b);
    const left = new DataChannelLink(a);
    const payload = new Uint8Array([4, 5, 6]);
    const sent = left.send(payload);
    const right = new DataChannelLink(fanB);
    const got = new Promise<Uint8Array>((resolve) => right.onData(resolve));
    await sent;
    expect(await got).toEqual(payload);
  });

  test('close before onClose still notifies the later listener', async () => {
    const [a, b] = pairDataChannels('peer');
    const fanB = fanoutDataChannel(b);
    const left = new DataChannelLink(a);
    left.close('bye');
    const right = new DataChannelLink(fanB);
    const closed = new Promise<string | undefined>((resolve) => right.onClose(resolve));
    expect(await closed).toBe('channel-closed');
    expect(fanB.isOpen()).toBe(false);
  });

  test('late handshake JSON does not close the link', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    let linkClosedReason: string | undefined;
    right.onClose((reason) => {
      linkClosedReason = reason;
    });
    a.sendMessage(
      JSON.stringify({
        t: 'hello',
        node_id: '00'.repeat(16),
        nonce: 'A'.repeat(43),
        dtls_fingerprint: { algorithm: 'sha-256', value: '00' },
      })
    );
    b.emitMessage('{"t":"done"}');
    expect({ linkClosedReason, channelOpen: b.isOpen() }).toEqual({
      linkClosedReason: undefined,
      channelOpen: true,
    });
    const got = new Promise<Uint8Array>((resolve) => right.onData(resolve));
    await left.send(new Uint8Array([4, 5]));
    expect(await got).toEqual(new Uint8Array([4, 5]));
    left.close();
    right.close();
  });

  test('protocol violation on inbound closes the channel', () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a);
    const right = new DataChannelLink(b);
    let closed = 0;
    right.onClose(() => {
      closed += 1;
    });
    const maxTotal = Math.ceil(MAX_REASSEMBLED_FRAME_BYTES / FRAGMENT_SEND_PAYLOAD_SIZE) + 1;
    const bad = new Uint8Array(8 + 1);
    bad[6] = maxTotal & 0xff;
    bad[7] = (maxTotal >>> 8) & 0xff;
    a.sendMessageBinary(Buffer.from(bad));
    expect(closed).toBe(1);
    expect(b.closed).toBe(true);
  });

  test('idle ping/pong is not delivered as application data', () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, livenessOpts(clock, 'right'));
    const right = new DataChannelLink(b, livenessOpts(clock, 'left'));
    const app: Uint8Array[] = [];
    right.onData((bytes) => {
      app.push(bytes);
    });
    clock.advance(30);
    expect(app).toEqual([]);
    expect(a.sent.some((chunk) => parseLivenessChunk(chunk) === 'ping')).toBe(true);
    clock.advance(DC_FLUSH_RETRY_MS);
    expect(b.sent.some((chunk) => parseLivenessChunk(chunk) === 'pong')).toBe(true);
    left.close();
    right.close();
  });

  test('inbound application data resets the idle ping timer', async () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, livenessOpts(clock));
    const right = new DataChannelLink(b, livenessOpts(clock));
    const pingCount = () => a.sent.filter((chunk) => parseLivenessChunk(chunk) === 'ping').length;
    // 开局 ping/pong 要过几拍 flush 才把 callbackDepth 降回 0，否则 send 会卡在假时钟上。
    clock.advance(24);
    expect(pingCount()).toBe(1);
    const got = new Promise<Uint8Array>((resolve) => left.onData(resolve));
    await right.send(new Uint8Array([9, 9]));
    expect(await got).toEqual(new Uint8Array([9, 9]));
    clock.advance(20);
    expect(pingCount()).toBe(1);
    left.close();
    right.close();
  });

  test('opening the link pings immediately and a pong proves it', () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, livenessOpts(clock, 'left'));
    const right = new DataChannelLink(b, livenessOpts(clock, 'right'));
    expect(left.proven).toBe(false);
    clock.advance(0);
    expect(a.sent.some((chunk) => parseLivenessChunk(chunk) === 'ping')).toBe(true);
    clock.advance(DC_FLUSH_RETRY_MS * 2);
    expect(left.proven).toBe(true);
    expect(right.proven).toBe(true);
    left.close();
    right.close();
  });

  test('logs one close line with reason, initiator, attempt, lifetime and proven', () => {
    const [raw] = pairDataChannels('peer');
    const fan = fanoutDataChannel(raw, { peer: 'peer-a' });
    bindChannelDiagnostics(fan, 'peer-a');
    const link = new DataChannelLink(fan, {
      liveness: false,
      peer: 'peer-a',
      attempt: 'dc:9',
      now: () => 5_000,
    });
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      link.close('liveness-timeout');
    } finally {
      console.log = orig;
    }
    const closed = lines.filter((line) => line.includes('datachannel closed'));
    expect(closed).toHaveLength(1);
    expect(closed[0]).toContain('reason=liveness-timeout');
    expect(closed[0]).toContain('initiator=local');
    expect(closed[0]).toContain('attempt=dc:9');
    expect(closed[0]).toContain('lifetime_ms=0');
    expect(closed[0]).toContain('proven=false');
  });

  test('a native close is logged as remote channel-closed', () => {
    const [raw] = pairDataChannels('peer');
    const fan = fanoutDataChannel(raw, { peer: 'peer-b' });
    bindChannelDiagnostics(fan, 'peer-b');
    const link = new DataChannelLink(fan, {
      liveness: false,
      peer: 'peer-b',
      attempt: 'dc:10',
      now: () => 8_000,
    });
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      raw.close();
    } finally {
      console.log = orig;
    }
    const closed = lines.filter((line) => line.includes('datachannel closed'));
    expect(closed).toHaveLength(1);
    expect(closed[0]).toContain('reason=channel-closed');
    expect(closed[0]).toContain('initiator=remote');
    expect(closed[0]).toContain('attempt=dc:10');
    expect(closed[0]).toContain('proven=false');
    expect(link.proven).toBe(false);
  });

  test('finishClose is idempotent so a dying channel yields one reason', () => {
    const [a] = pairDataChannels('peer');
    const left = new DataChannelLink(a, { liveness: false });
    const reasons: string[] = [];
    left.onClose((why) => {
      reasons.push(why ?? '');
    });
    a.emitError('boom');
    a.close();
    left.close('again');
    expect(reasons).toEqual(['boom']);
  });

  test('silence closes the link after the liveness timeout', () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    a.dropSend = true;
    const left = new DataChannelLink(a, livenessOpts(clock, 'silenced'));
    const right = new DataChannelLink(b, livenessOpts(clock, 'peer-a'));
    let reason: string | undefined;
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      right.onClose((why) => {
        reason = why;
      });
      clock.advance(100);
      expect(reason).toBe('liveness-timeout');
      expect(b.closed).toBe(true);
      expect(a.closed).toBe(true);
      expect(
        lines.some(
          (line) =>
            line.includes('[mesh][rtc] liveness timeout') &&
            line.includes('peer=peer-a') &&
            line.includes('idle_ms=')
        )
      ).toBe(true);
    } finally {
      console.log = orig;
      left.close();
      right.close();
    }
  });

  test('round-trips a 1 MiB mux DATA frame over 16 KiB fragments', async () => {
    const [a, b] = pairDataChannels('peer');
    a.maxSize = 64 * 1024;
    b.maxSize = 64 * 1024;
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    const muxLeft = new LinkMux(left, { role: 'initiator' });
    const muxRight = new LinkMux(right, { role: 'acceptor' });
    const incoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      muxRight.onStream(resolve)
    );
    const out = await muxLeft.openStream(new Uint8Array([1]));
    const inn = await incoming;
    const reader = inn.readable.getReader();
    const payload = new Uint8Array(1024 * 1024).fill(5);
    await out.write(payload);
    // 发送端按 ≤256 KiB 切帧，收端拼回整段后比对。
    let total = 0;
    let allFives = true;
    while (total < payload.byteLength) {
      const chunk = await reader.read();
      if (chunk.done || !chunk.value) break;
      total += chunk.value.bytes.byteLength;
      if (!chunk.value.bytes.every((v) => v === 5)) allFives = false;
    }
    expect(total).toBe(payload.byteLength);
    expect(allFives).toBe(true);
    out.end();
    inn.end();
  });

  test('buffers more than 32 small frames while onData is detached', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false, peer: 'peer-b' });
    const sends: Array<Promise<void>> = [];
    for (let i = 0; i < 40; i++) {
      sends.push(left.send(new Uint8Array([i])));
    }
    await Promise.all(sends);
    expect(b.closed).toBe(false);
    const got: number[] = [];
    right.onData((bytes) => {
      got.push(bytes[0] ?? -1);
    });
    expect(got).toHaveLength(40);
    left.close();
    right.close();
  });

  test('closes the channel on pending-frame overflow instead of dropping', async () => {
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a);
    const right = new DataChannelLink(b, { peer: 'peer-b' });
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      const sends: Array<Promise<void>> = [];
      (right as unknown as { pendingBytes: number }).pendingBytes = FANOUT_MAX_PENDING_BYTES;
      sends.push(left.send(new Uint8Array([1])).catch(() => undefined));
      await Promise.all(sends);
      expect(b.closed).toBe(true);
      expect(
        lines.some(
          (line) =>
            line.includes('[mesh][rtc] buffer overflow') &&
            line.includes('peer=peer-b') &&
            line.includes('dropped=')
        )
      ).toBe(true);
    } finally {
      console.log = orig;
      left.close();
    }
  });

  test('WINDOW and liveness bypass a saturated data send path', async () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const left = new DataChannelLink(a, livenessOpts(clock, 'right'));
    const right = new DataChannelLink(b, livenessOpts(clock, 'left'));
    clock.advance(0);
    a.buffered = DC_HIGH_WATER_BYTES + 1;

    let dataResolved = false;
    const dataSent = left.send(new Uint8Array(FRAGMENT_SEND_PAYLOAD_SIZE + 4).fill(1)).then(() => {
      dataResolved = true;
    });
    await Promise.resolve();
    expect(dataResolved).toBe(false);
    // 放行点只隔一个宏任务，ping 与 pong 都可能已发出：断言的是只有 liveness 越过高水位
    expect(a.sent.every((chunk) => parseLivenessChunk(chunk) !== null)).toBe(true);

    const windowFrame = encodeFrame({
      streamId: 1,
      op: FrameOp.WINDOW,
      payload: encodeWindowPayload(4096),
    });
    await left.send(windowFrame);
    expect(a.sent.some((chunk) => muxOpFromChunk(chunk) === FrameOp.WINDOW)).toBe(true);

    clock.advance(30);
    expect(a.sent.some((chunk) => parseLivenessChunk(chunk) === 'ping')).toBe(true);
    expect(dataResolved).toBe(false);

    a.buffered = 0;
    a.emitLow();
    clock.advance(DC_FLUSH_RETRY_MS);
    await dataSent;
    expect(dataResolved).toBe(true);
    left.close();
    right.close();
  });

  test('a WINDOW frame overtakes the remaining fragments of a DATA frame held at high water', async () => {
    const clock = new FakeClock();
    const [a] = pairDataChannels('peer');
    const left = new DataChannelLink(a, {
      liveness: false,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });
    clock.advance(0);
    a.acceptButReturnFalse = true;
    a.buffered = DC_HIGH_WATER_BYTES - 100;
    let dataResolved = false;
    const dataSent = left.send(new Uint8Array(FRAGMENT_SEND_PAYLOAD_SIZE + 4).fill(9)).then(() => {
      dataResolved = true;
    });
    await Promise.resolve();
    expect(a.sent).toHaveLength(1);
    expect(muxOpFromChunk(a.sent[0] as Uint8Array)).not.toBe(FrameOp.WINDOW);

    const windowFrame = encodeFrame({
      streamId: 1,
      op: FrameOp.WINDOW,
      payload: encodeWindowPayload(64),
    });
    await left.send(windowFrame);
    expect(a.sent).toHaveLength(2);
    expect(muxOpFromChunk(a.sent[1] as Uint8Array)).toBe(FrameOp.WINDOW);
    expect(dataResolved).toBe(false);

    a.buffered = 0;
    a.emitLow();
    clock.advance(0);
    await dataSent;
    expect(a.sent).toHaveLength(3);
    left.close();
  });

  test('sends inside the onBufferedAmountLow callback wait for the next macrotask and are not dropped', async () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const opts = {
      liveness: false,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    };
    const left = new DataChannelLink(a, opts);
    const right = new DataChannelLink(b, opts);
    clock.advance(0);
    const got: Uint8Array[] = [];
    right.onData((frame) => got.push(frame));
    a.buffered = DC_HIGH_WATER_BYTES + 1;
    const payload = (fill: number) => new Uint8Array(64).fill(fill);
    const first = left.send(payload(1));
    expect(a.sent).toHaveLength(0);
    a.buffered = 0;
    a.emitLow();
    const second = left.send(payload(2));
    expect(a.sent).toHaveLength(0);
    clock.advance(0);
    await Promise.all([first, second]);
    expect(got).toEqual([payload(1), payload(2)]);
    left.close();
    right.close();
  });

  test('sends right after the onOpen callback wait for the next macrotask', async () => {
    const clock = new FakeClock();
    const [a] = pairDataChannels('peer');
    const left = new DataChannelLink(a, {
      liveness: false,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });
    const sent = left.send(new Uint8Array([7]));
    expect(a.sent).toHaveLength(0);
    clock.advance(0);
    await sent;
    expect(a.sent).toHaveLength(1);
    left.close();
  });

  test('close cancels the pending guard timer', () => {
    const live = new Set<unknown>();
    const clock = new FakeClock();
    const [a] = pairDataChannels('peer');
    const left = new DataChannelLink(a, {
      liveness: false,
      setTimeoutFn: (fn, ms) => {
        const handle = clock.setTimeout(() => {
          live.delete(handle);
          fn();
        }, ms);
        live.add(handle);
        return handle;
      },
      clearTimeoutFn: (handle) => {
        live.delete(handle);
        clock.clearTimeout(handle);
      },
    });
    expect(live.size).toBe(1);
    left.close();
    expect(live.size).toBe(0);
  });

  test('native send returning false under backlog counts once: no duplicate, fast indices aligned', async () => {
    const [a, b] = pairDataChannels('peer');
    const [fa, fb] = pairDataChannels('peer-rt');
    const opts = { liveness: false, fastPath: true, fastCopyDelayMs: 0 };
    const left = new DataChannelLink(a, opts);
    const right = new DataChannelLink(b, opts);
    left.attachFastChannel(fa);
    right.attachFastChannel(fb);
    const got: Uint8Array[] = [];
    right.onData((frame) => got.push(frame));
    a.returnFalseWhileQueued = true;
    a.buffered = 8 * 1024;
    a.drainOnSend = 4 * 1024;
    for (let i = 1; i <= 3; i++) {
      await left.send(
        encodeFrame({ streamId: 1, op: FrameOp.WINDOW, payload: encodeWindowPayload(i) })
      );
    }
    expect(a.sent).toHaveLength(3);
    expect(got).toHaveLength(3);

    a.dropSend = true;
    await left.send(new Uint8Array([42]));
    expect(got.at(-1)).toEqual(new Uint8Array([42]));
    a.dropSend = false;
    b.emitMessage(Buffer.from(a.sent.at(-1) as Uint8Array));
    expect(got).toHaveLength(4);
    expect(right.stats()).toMatchObject({ deliveredEarly: 1, droppedDup: 1, desync: 0 });
    left.close();
  });

  test('WINDOW still reopens the send window when native send from onMessage is a no-op', async () => {
    const [a, b] = pairDataChannels('peer');
    a.dropSendsFromReceiveCallback = true;
    b.dropSendsFromReceiveCallback = true;
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    const muxA = new LinkMux(left, { role: 'initiator', streamWindow: 1024 });
    const muxB = new LinkMux(right, { role: 'acceptor', streamWindow: 1024 });
    const incoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      muxB.onStream(resolve)
    );
    const out = await muxA.openStream(new Uint8Array([1]));
    const inn = await incoming;
    const reader = inn.readable.getReader();
    const firstRead = reader.read();
    await out.write(new Uint8Array(1024).fill(1));
    expect((await firstRead).value?.bytes.byteLength).toBe(1024);

    const extraRead = reader.read();
    const extra = out.write(new Uint8Array([2]));
    const outcome = await Promise.race([
      extra.then(() => 'wrote' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 400)),
    ]);
    expect(outcome).toBe('wrote');
    expect((await extraRead).value?.bytes).toEqual(new Uint8Array([2]));
    out.end();
    inn.end();
    left.close();
    right.close();
  });

  test('treats a native send that returns false but raises bufferedAmount as accepted', async () => {
    const [a, b] = pairDataChannels('peer');
    a.acceptButReturnFalse = true;
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    const payload = new Uint8Array(FRAGMENT_SEND_PAYLOAD_SIZE + 4).fill(3);
    await left.send(payload);
    expect(a.sent.length).toBe(2);
    expect(a.buffered).toBe(payload.byteLength + 2 * FRAGMENT_HEADER_SIZE);
    left.close();
    right.close();
  });

  test('WINDOW from a keeping-up reader still transmits when native onMessage has not unwound', async () => {
    const [a, b] = pairDataChannels('peer');
    a.dropSendsFromReceiveCallback = true;
    b.dropSendsFromReceiveCallback = true;
    a.holdReceiveCallbackMicrotasks = true;
    b.holdReceiveCallbackMicrotasks = true;
    const left = new DataChannelLink(a, { liveness: false });
    const right = new DataChannelLink(b, { liveness: false });
    const muxA = new LinkMux(left, { role: 'initiator', streamWindow: 1024 });
    const muxB = new LinkMux(right, { role: 'acceptor', streamWindow: 1024 });
    const incoming = new Promise<import('@vibeterm/shared/link').LinkStream>((resolve) =>
      muxB.onStream(resolve)
    );
    const out = await muxA.openStream(new Uint8Array([1]));
    const inn = await incoming;
    const reader = inn.readable.getReader();

    const got: Uint8Array[] = [];
    const readP = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) got.push(value.bytes);
      }
    })();

    await out.write(new Uint8Array(1024).fill(1));
    await out.write(new Uint8Array(1024).fill(2));
    await out.end();
    await inn.end();
    await readP;

    expect(got.map((chunk) => chunk.byteLength)).toEqual([1024, 1024]);
    expect(got[0]?.[0]).toBe(1);
    expect(got[1]?.[0]).toBe(2);
    left.close();
    right.close();
  });
});

async function collectUnhandled(run: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  const events = process as unknown as {
    on(event: string, listener: (reason: unknown) => void): void;
    off(event: string, listener: (reason: unknown) => void): void;
  };
  events.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await Bun.sleep(20);
  } finally {
    events.off('unhandledRejection', onUnhandled);
  }
  return unhandled;
}

describe('DataChannelLink fast path (peer-rt)', () => {
  function fastPair(opts?: { negotiated?: boolean }) {
    const negotiated = opts?.negotiated ?? true;
    const [a, b] = pairDataChannels('peer');
    const [fa, fb] = pairDataChannels('peer-rt');
    const linkOpts = { liveness: false, fastPath: negotiated, fastCopyDelayMs: 0 };
    const left = new DataChannelLink(a, linkOpts);
    const right = new DataChannelLink(b, linkOpts);
    left.attachFastChannel(fa);
    right.attachFastChannel(fb);
    const got: Uint8Array[] = [];
    right.onData((frame) => got.push(frame));
    return { a, b, fa, fb, left, right, got };
  }

  test('old peer: no fast path, peer-rt is refused and the wire is unchanged', async () => {
    const { a, fa, left, right, got } = fastPair({ negotiated: false });
    expect(fa.closed).toBe(true);
    await left.send(new Uint8Array([1, 2, 3]));
    expect(got).toEqual([new Uint8Array([1, 2, 3])]);
    expect(a.sent).toEqual([fragmentFrame(1, new Uint8Array([1, 2, 3]))[0] as Uint8Array]);
    expect(left.stats()).toBeNull();
    expect(right.stats()).toBeNull();
    left.close();
  });

  test('healthy link: reliable wins and the late fast copy is dropped', async () => {
    const { fa, left, right, got } = fastPair();
    await left.send(new Uint8Array([4, 5]));
    expect(got).toEqual([new Uint8Array([4, 5])]);
    expect(fa.sent.length).toBe(1);
    expect(left.stats()).toMatchObject({ fastActive: 1, copiesSent: 1 });
    expect(right.stats()).toMatchObject({ deliveredEarly: 0, fastLate: 1, desync: 0 });
    left.close();
  });

  test('lost reliable packet: fast copy is delivered first, reliable duplicate dropped', async () => {
    const { a, b, left, right, got } = fastPair();
    a.dropSend = true;
    await left.send(new Uint8Array([1]));
    await left.send(new Uint8Array([2]));
    expect(got).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    expect(right.stats()).toMatchObject({ deliveredEarly: 2 });
    a.dropSend = false;
    for (const held of a.sent) b.emitMessage(Buffer.from(held));
    await left.send(new Uint8Array([3]));
    expect(got).toEqual([new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])]);
    expect(right.stats()).toMatchObject({ deliveredEarly: 2, droppedDup: 2, desync: 0 });
    left.close();
  });

  test('fast copy ahead of a lost earlier message waits for the reliable gap', async () => {
    const { a, b, fa, left, got } = fastPair();
    a.dropSend = true;
    fa.dropSend = true;
    await left.send(new Uint8Array([1]));
    fa.dropSend = false;
    await left.send(new Uint8Array([2]));
    expect(got).toEqual([]);
    a.dropSend = false;
    b.emitMessage(Buffer.from(a.sent[0] as Uint8Array));
    expect(got).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    b.emitMessage(Buffer.from(a.sent[1] as Uint8Array));
    expect(got.length).toBe(2);
    left.close();
  });

  test('large frames and oversized single fragments are not copied', async () => {
    const { fa, left, got } = fastPair();
    await left.send(new Uint8Array(FRAGMENT_SEND_PAYLOAD_SIZE + 4).fill(1));
    await left.send(new Uint8Array(FAST_COPY_MAX_BYTES).fill(2));
    expect(fa.sent.length).toBe(0);
    expect(got.length).toBe(2);
    expect(left.stats()).toMatchObject({ copiesSent: 0 });
    left.close();
  });

  test('peer-rt closing mid-stream falls back to the reliable path', async () => {
    const { fa, left, right, got } = fastPair();
    await left.send(new Uint8Array([1]));
    fa.close();
    await left.send(new Uint8Array([2]));
    await left.send(new Uint8Array([3]));
    expect(got).toEqual([new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])]);
    expect(left.stats()).toMatchObject({ fastActive: 0, copiesSent: 1 });
    expect(right.stats()).toMatchObject({ fastActive: 0, desync: 0 });
    let closed = false;
    left.onClose(() => {
      closed = true;
    });
    expect(closed).toBe(false);
    left.close();
  });

  test('mismatched reliable message after an early copy closes the link as desync', async () => {
    const [a, b] = pairDataChannels('peer');
    const [fa, fb] = pairDataChannels('peer-rt');
    const right = new DataChannelLink(b, {
      liveness: false,
      fastPath: true,
      peer: 'desync-peer',
    });
    right.attachFastChannel(fb);
    const reasons: Array<string | undefined> = [];
    right.onClose((reason) => reasons.push(reason));
    fa.sendMessageBinary(encodeFastCopy(0, fragmentFrame(1, new Uint8Array([1]))[0] as Uint8Array));
    a.sendMessageBinary(fragmentFrame(1, new Uint8Array([9]))[0] as Uint8Array);
    expect(reasons).toEqual(['fast-path-desync']);
    expect(fastPathCoolingFor('desync-peer')).toBe(true);
    resetFastPathDesyncForTest();
  });

  test('a late fast copy does not delay the reply on the reliable channel', () => {
    const replyAt = (fastPath: boolean): number => {
      const clock = new FakeClock();
      const [a, b] = pairDataChannels('peer');
      const [fa, fb] = pairDataChannels('peer-rt');
      const right = new DataChannelLink(b, {
        liveness: false,
        fastPath,
        now: clock.now,
        setTimeoutFn: clock.setTimeout,
        clearTimeoutFn: clock.clearTimeout,
      });
      right.attachFastChannel(fb);
      const keystroke = fragmentFrame(1, new Uint8Array([1]))[0] as Uint8Array;
      a.sendMessageBinary(keystroke);
      void right.send(new Uint8Array([2]));
      clock.advance(5);
      if (fastPath) fa.sendMessageBinary(encodeFastCopy(0, keystroke));
      for (let t = 5; t < 40; t++) {
        if (b.sent.length > 0) return t;
        clock.advance(1);
      }
      return -1;
    };
    const base = replyAt(false);
    expect(base).toBeGreaterThan(0);
    expect(replyAt(true)).toBe(base);
  });

  test('outbound after an inbound callback goes out on the next macrotask', () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const right = new DataChannelLink(b, {
      liveness: false,
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });
    for (let round = 0; round < 3; round++) {
      a.sendMessageBinary(fragmentFrame(round + 1, new Uint8Array([1]))[0] as Uint8Array);
      void right.send(new Uint8Array([2]));
      expect(b.sent.length).toBe(round);
      clock.advance(0);
      expect(b.sent.length).toBe(round + 1);
    }
    right.close();
  });

  test('a ctl frame leaves one macrotask after the callback while inbound DATA keeps arriving', () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const right = new DataChannelLink(b, {
      liveness: false,
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });
    right.onData(() => {});
    clock.advance(0);
    let frameId = 0;
    const inbound = () =>
      a.sendMessageBinary(fragmentFrame(++frameId, new Uint8Array(1024))[0] as Uint8Array);
    const ctl = (tag: number) =>
      encodeFrame({ streamId: CTL_STREAM_ID, op: FrameOp.DATA, payload: new Uint8Array([tag]) });
    for (let i = 1; i <= 20; i++) {
      inbound();
      void right.send(ctl(i));
      inbound();
      expect(b.sent).toHaveLength(i - 1);
      clock.advance(0);
      expect(b.sent).toHaveLength(i);
      clock.advance(1);
    }
    right.close();
  });

  test('liveness and ctl-stream frames advance the index but get no fast copy', async () => {
    const clock = new FakeClock();
    const [a, b] = pairDataChannels('peer');
    const [fa, fb] = pairDataChannels('peer-rt');
    const fast = { fastPath: true, fastCopyDelayMs: 0 };
    const left = new DataChannelLink(a, { ...livenessOpts(clock, 'left'), ...fast });
    const right = new DataChannelLink(b, { ...livenessOpts(clock, 'right'), ...fast });
    left.attachFastChannel(fa);
    right.attachFastChannel(fb);
    const got: Uint8Array[] = [];
    right.onData((frame) => got.push(frame));
    const pingsBefore = a.sent.filter((c) => parseLivenessChunk(c) === 'ping').length;
    clock.advance(40);
    expect(a.sent.filter((c) => parseLivenessChunk(c) === 'ping').length).toBeGreaterThan(
      pingsBefore
    );
    const ctl = encodeFrame({ streamId: 0, op: FrameOp.DATA, payload: new Uint8Array([9]) });
    const sendCtl = left.send(ctl);
    clock.advance(DC_FLUSH_RETRY_MS * 2);
    await sendCtl;
    expect(fa.sent.length).toBe(0);
    expect(fb.sent.length).toBe(0);
    const sendData = left.send(new Uint8Array([4, 5]));
    clock.advance(DC_FLUSH_RETRY_MS * 2);
    await sendData;
    expect(fa.sent.length).toBe(1);
    expect(got).toEqual([ctl, new Uint8Array([4, 5])]);
    expect(left.stats()).toMatchObject({ copiesSent: 1 });
    expect(right.stats()).toMatchObject({ fastLate: 1, desync: 0 });
    left.close();
    right.close();
  });

  test('link close also closes peer-rt', () => {
    const { fa, fb, left } = fastPair();
    left.close();
    expect(fa.closed).toBe(true);
    expect(fb.closed).toBe(true);
  });
});
