import { describe, expect, test } from 'bun:test';
import { wsBorsh } from '@vibeterm/shared';
import type { LinkSession } from '@vibeterm/shared/link';
import {
  ForwardWsPumps,
  PATH_SWITCH_CLOSE_REASON,
  STREAM_MIGRATE_COOLDOWN_MS,
} from './forwarder-ws-pump';
import type { MeshServerWebSocket, OpenedWsStream, PeerLinkProvider } from './mesh-deps';
import type { PathSwitchEvent } from './path-switch-events';
import { noteWsStreamLink } from './ws-stream-link';

const NODE = 'bb'.repeat(16);
const OTHER_NODE = 'cc'.repeat(16);

type FakeStream = OpenedWsStream & {
  closedWith: { code?: number; reason?: string } | null;
  sent: Uint8Array[];
  link: LinkSession;
  deliver: (bytes: Uint8Array) => void;
};

function fakeLink(name: string): LinkSession {
  return { name } as unknown as LinkSession;
}

function helloS2CBytes(): Uint8Array {
  return wsBorsh.encodeEnvelope(
    wsBorsh.KIND_HELLO_S2C,
    wsBorsh.encodePayload(wsBorsh.schema.HelloS2CSchema, {
      serverImpl: 'vibeterm-gateway',
      serverVersion: '2.0.0',
      selectedVersion: wsBorsh.CURRENT_VERSION,
      maxFrameBytes: wsBorsh.DEFAULT_MAX_FRAME_BYTES,
      heartbeatIntervalMs: 15_000,
      capabilities: [],
    }),
    1
  );
}

/** `answerHello`：像节点一样回应 HELLO_C2S（续流时用）。 */
function fakeStream(link: LinkSession, answerHello = false): FakeStream {
  const closeCbs: Array<(info: { code?: number; reason?: string }) => void> = [];
  const messageCbs: Array<(bytes: Uint8Array) => void> = [];
  const stream: FakeStream = {
    closedWith: null,
    sent: [],
    link,
    deliver(bytes) {
      for (const cb of messageCbs) cb(bytes);
    },
    async send(bytes) {
      stream.sent.push(bytes);
      if (answerHello && wsBorsh.decodeEnvelopeView(bytes).kind === wsBorsh.KIND_HELLO_C2S) {
        queueMicrotask(() => stream.deliver(helloS2CBytes()));
      }
    },
    onMessage(cb) {
      messageCbs.push(cb);
    },
    onClose(cb) {
      closeCbs.push(cb);
    },
    close(code, reason) {
      if (stream.closedWith) return;
      stream.closedWith = { code, reason };
      for (const cb of closeCbs) cb({ code, reason });
    },
  };
  return noteWsStreamLink(stream, link);
}

function fakeWs(nodeId: string): MeshServerWebSocket & { closed: boolean } {
  const ws = {
    data: { kind: 'mesh-forward-ws', nodeId, auth: 'sid' },
    closed: false,
    send: () => 1,
    close() {
      ws.closed = true;
    },
  };
  return ws as unknown as MeshServerWebSocket & { closed: boolean };
}

function helloBytes(): Uint8Array {
  const payload = wsBorsh.encodePayload(wsBorsh.schema.HelloC2SSchema, {
    clientImpl: 'migrate-test',
    clientVersion: '1.1.23',
    maxFrameBytes: wsBorsh.DEFAULT_MAX_FRAME_BYTES,
    supportsCompression: false,
    supportsDiffSnapshot: false,
  });
  return wsBorsh.encodeEnvelope(wsBorsh.KIND_HELLO_C2S, payload, 1);
}

function harness() {
  const oldLink = fakeLink('old-live');
  const newLink = fakeLink('new-live');
  const clock = { now: 1_000_000 };
  let live: LinkSession = newLink;
  /** 先于 live 出队：模拟 failover 取链时 live 还没换过来。 */
  const dialQueue: LinkSession[] = [];
  const opened: FakeStream[] = [];
  const logs: string[] = [];
  let emit: ((event: PathSwitchEvent) => void) | null = null;
  const peers: PeerLinkProvider = {
    getLink: async () => dialQueue.shift() ?? live,
    liveLinkOf: () => live,
    listReach: () => new Map(),
    onNodeEvent: () => () => {},
    transportOf: () => 'dc',
    onPathSwitch: (cb) => {
      emit = cb;
      return () => {
        emit = null;
      };
    },
  };
  const pumps = new ForwardWsPumps({
    peers,
    streams: {
      openHttpStream: async () => {
        throw new Error('unused');
      },
      openWsStream: async (link) => {
        const stream = fakeStream(link, true);
        opened.push(stream);
        return stream;
      },
    },
    sleep: async () => {},
    log: (line) => logs.push(line),
    now: () => clock.now,
  });
  const switchLive = (from: LinkSession = oldLink, to: LinkSession = newLink, urgent = false) => {
    live = to;
    emit?.({ nodeId: NODE, from, to, fromTransport: 'relay', toTransport: 'dc', urgent });
  };
  return { oldLink, newLink, clock, dialQueue, opened, logs, pumps, switchLive };
}

/** 浏览器 HELLO 已发、节点 HELLO 已回：首次握手完成，可以迁。 */
function handshake(pumps: ForwardWsPumps, ws: MeshServerWebSocket, stream: FakeStream): void {
  pumps.handleForwardSocketMessage(ws, helloBytes());
  stream.deliver(helloS2CBytes());
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('ForwardWsPumps migration on a path switch (A15)', () => {
  test('a resumable pane stream on the old live moves to the new live, browser untouched', async () => {
    const h = harness();
    const ws = fakeWs(NODE);
    const stream = fakeStream(h.oldLink);
    h.pumps.attachForwardPump(ws, stream);
    handshake(h.pumps, ws, stream);
    h.switchLive();
    await flush();
    expect(stream.closedWith?.reason).toBe(PATH_SWITCH_CLOSE_REASON);
    expect(h.opened.map((row) => row.link)).toEqual([h.newLink]);
    expect(h.opened[0]?.sent.length).toBeGreaterThan(0);
    expect(ws.closed).toBe(false);
    expect(h.logs.some((line) => line.includes('[mesh][stream] migrate'))).toBe(true);
    expect(h.logs.some((line) => line.includes('close_reason=path-switch'))).toBe(true);
  });

  test('a stream whose node HELLO has not come back yet moves only after it does', async () => {
    const h = harness();
    const ws = fakeWs(NODE);
    const stream = fakeStream(h.oldLink);
    h.pumps.attachForwardPump(ws, stream);
    h.pumps.handleForwardSocketMessage(ws, helloBytes());
    h.switchLive();
    await flush();
    expect(stream.closedWith).toBeNull();
    stream.deliver(helloS2CBytes());
    await flush();
    expect(stream.closedWith?.reason).toBe(PATH_SWITCH_CLOSE_REASON);
    expect(h.opened.map((row) => row.link)).toEqual([h.newLink]);
  });

  test('a non-urgent second switch inside the cooldown waits; an urgent one does not', async () => {
    const h = harness();
    const third = fakeLink('third');
    const ws = fakeWs(NODE);
    const stream = fakeStream(h.oldLink);
    h.pumps.attachForwardPump(ws, stream);
    handshake(h.pumps, ws, stream);
    h.switchLive();
    await flush();
    expect(h.opened.map((row) => row.link)).toEqual([h.newLink]);
    h.clock.now += STREAM_MIGRATE_COOLDOWN_MS / 2;
    h.switchLive(h.newLink, third);
    await flush();
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]?.closedWith).toBeNull();
    h.switchLive(h.newLink, third, true);
    await flush();
    expect(h.opened[0]?.closedWith?.reason).toBe(PATH_SWITCH_CLOSE_REASON);
    expect(h.opened.map((row) => row.link)).toEqual([h.newLink, third]);
  });

  test('a switch during a failover is followed once the failover binds', async () => {
    const h = harness();
    const third = fakeLink('third');
    const ws = fakeWs(NODE);
    const stream = fakeStream(h.oldLink);
    h.pumps.attachForwardPump(ws, stream);
    handshake(h.pumps, ws, stream);
    h.dialQueue.push(h.newLink);
    stream.close(1006, 'link-lost');
    h.switchLive(h.oldLink, third);
    await flush();
    await flush();
    expect(h.opened.map((row) => row.link)).toEqual([h.newLink, third]);
    expect(h.opened[0]?.closedWith?.reason).toBe(PATH_SWITCH_CLOSE_REASON);
    expect(ws.closed).toBe(false);
  });

  test('streams on other links, other nodes, or without a HELLO are not moved', async () => {
    const h = harness();
    const onOtherLink = fakeStream(fakeLink('standby'));
    const otherNode = fakeStream(h.oldLink);
    const noHello = fakeStream(h.oldLink);
    const wsA = fakeWs(NODE);
    const wsB = fakeWs(OTHER_NODE);
    const wsC = fakeWs(NODE);
    h.pumps.attachForwardPump(wsA, onOtherLink);
    h.pumps.attachForwardPump(wsB, otherNode);
    h.pumps.attachForwardPump(wsC, noHello);
    handshake(h.pumps, wsA, onOtherLink);
    handshake(h.pumps, wsB, otherNode);
    h.switchLive();
    await flush();
    expect(onOtherLink.closedWith).toBeNull();
    expect(otherNode.closedWith).toBeNull();
    expect(noHello.closedWith).toBeNull();
    expect(h.opened).toEqual([]);
  });
});
