import { wsBorsh } from '@vibeterm/shared';
import {
  type ForwardPump as FailoverPump,
  STREAM_FAILOVER_NO_HELLO_LIMIT,
  runStreamFailover,
} from './forwarder-failover';
import {
  FORWARD_WS_LINK_FAILURE_CODE,
  PendingForwardOpen,
  discardPendingStream,
  pendingMeta,
} from './forwarder-ws-upgrade';
import {
  type MeshServerWebSocket,
  type OpenedWsStream,
  type PeerLinkProvider,
  type PeerTransportKind,
  STREAM_QUEUE_MAX_BYTES,
  STREAM_QUEUE_MAX_FRAMES,
  STREAM_QUEUE_OVERFLOW_REASON,
  type StreamOpener,
} from './mesh-deps';
import type { PathSwitchEvent } from './path-switch-events';
import { isTerminalStreamClose } from './stream-close-code';
import { StreamReplayState, rejectStaleNodeStream } from './stream-replay-state';
import { wsStreamLinkOf } from './ws-stream-link';

/** 选路切换主动迁移转发流时关旧流的原因（对端节点按普通断开处理，会话留在续接窗口里）。 */
export const PATH_SWITCH_CLOSE_REASON = 'path-switch';

/** 同一条转发流两次非紧迫迁移的最小间隔：选路短时连切时不反复关流、续流。 */
export const STREAM_MIGRATE_COOLDOWN_MS = 10_000;

type ForwardPump = FailoverPump & {
  ws: MeshServerWebSocket;
  generation: number;
  browserPaused: boolean;
  inboundHold: Uint8Array[];
  inboundHoldBytes: number;
  tornDown: boolean;
  lastMigrateAt: number;
  /** 暂时迁不了（续流中 / 首次握手未完成 / 冷却中）的最新切换；之后若流仍不在其目标上再迁。 */
  pendingSwitch: PathSwitchEvent | null;
  pendingTimer: ReturnType<typeof setTimeout> | null;
};

export class ForwardWsPumps {
  private readonly pumps = new Map<MeshServerWebSocket, ForwardPump>();
  constructor(
    private readonly deps: {
      peers: PeerLinkProvider;
      streams: StreamOpener;
      sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
      log: (line: string) => void;
      now?: () => number;
    }
  ) {
    deps.peers.onPathSwitch?.((event) => this.migrate(event));
  }
  get log(): (line: string) => void {
    return this.deps.log;
  }
  private get sleep() {
    return this.deps.sleep;
  }

  handleForwardSocketMessage(ws: MeshServerWebSocket, message: unknown): void {
    const pump = this.pumps.get(ws);
    if (!pump || pump.browserClosed) return;
    const bytes = toBytes(message);
    if (!bytes) return;
    const hadHello = Boolean(pump.replay.hello);
    pump.replay.noteOutbound(bytes);
    if (pump.failingOver || !pump.stream) {
      if (!enqueueFrame(pump, bytes)) this.failPump(pump, STREAM_QUEUE_OVERFLOW_REASON);
      if (!hadHello && pump.replay.hello) pump.helloWait?.();
      return;
    }
    this.sendToStream(pump, pump.stream, bytes);
  }

  handleForwardSocketDrain(ws: MeshServerWebSocket): void {
    const pump = this.pumps.get(ws);
    if (!pump || pump.browserClosed) return;
    pump.browserPaused = false;
    this.flushInbound(pump);
  }

  handleForwardSocketClose(ws: MeshServerWebSocket, code?: number, reason?: string): void {
    const pump = this.pumps.get(ws);
    if (!pump) {
      discardPendingStream(ws.data?.token);
      return;
    }
    this.closePump(pump, { code, reason });
  }

  attachForwardPump(ws: MeshServerWebSocket, stream: OpenedWsStream | PendingForwardOpen): void {
    const meta = pendingMeta.get(stream);
    const pump: ForwardPump = {
      id: crypto.randomUUID().slice(0, 8),
      ws,
      nodeId: meta?.nodeId ?? ws.data.nodeId ?? '',
      auth: meta?.auth ?? ws.data.auth ?? '',
      cid: meta?.cid ?? ws.data.cid,
      ...(meta?.share ? { share: meta.share } : {}),
      ...(meta?.pop ? { pop: meta.pop } : {}),
      stream: null,
      boundTransport: meta?.transport ?? null,
      replay: new StreamReplayState(),
      generation: 0,
      browserClosed: false,
      failingOver: false,
      failoverAbort: null,
      queue: [],
      queuedAt: [],
      helloWait: null,
      resumeWait: null,
      streamAlive: true,
      inflight: null,
      queueBytes: 0,
      browserPaused: false,
      inboundHold: [],
      inboundHoldBytes: 0,
      deadOpens: 0,
      sawInbound: false,
      tornDown: false,
      lastMigrateAt: Number.NEGATIVE_INFINITY,
      pendingSwitch: null,
      pendingTimer: null,
    };
    this.pumps.set(ws, pump);
    if (stream instanceof PendingForwardOpen) {
      pump.failoverAbort = stream.abort;
      stream.attach(
        (opened) => {
          if (pump.browserClosed) return opened.close();
          pump.failoverAbort = null;
          this.bindStream(pump, opened, meta?.transport ?? null);
          const queued = pump.queue.splice(0);
          pump.queuedAt.length = 0;
          pump.queueBytes = 0;
          for (const bytes of queued) this.sendToStream(pump, opened, bytes);
          this.followPendingSwitch(pump);
        },
        (reason) => this.closePump(pump, { code: FORWARD_WS_LINK_FAILURE_CODE, reason })
      );
    } else {
      this.bindStream(pump, stream, meta?.transport ?? null);
    }
  }

  private bindStream(
    pump: ForwardPump,
    stream: OpenedWsStream,
    transport: PeerTransportKind | null
  ): void {
    pump.generation += 1;
    const generation = pump.generation;
    pump.stream = stream;
    pump.boundTransport = transport;
    pump.streamAlive = true;
    pump.sawInbound = false;
    stream.onMessage((bytes) => {
      if (generation !== pump.generation || pump.browserClosed) return;
      this.handleRemoteBytes(pump, bytes);
    });
    stream.onClose((info) => {
      if (generation !== pump.generation || pump.browserClosed || pump.tornDown) return;
      pump.streamAlive = false;
      pump.helloWait?.();
      pump.helloWait = null;
      // 节点端主动终止（会话失效 / 分享结束）：重连也不会成功，直接把关闭码透到浏览器。
      if (isTerminalStreamClose(info)) {
        this.closePump(pump, info);
        return;
      }
      this.noteSilentDeath(pump);
      if (pump.tornDown || pump.failingOver) return;
      void this.failover(pump, info ?? {});
    });
  }

  /**
   * A15：选路把对端 live 换了。开在旧 live 上、首次握手已完成的转发流主动走 failover/续流迁到新 live：
   * 先作废旧流的 generation（它的 onClose 不再触发第二轮），以 `path-switch` 关掉旧流，再按游标续上。
   * 浏览器侧连接不断。暂时迁不了的流记下最新目标，续流 / 握手 / 冷却结束后再迁。
   */
  migrate(event: PathSwitchEvent): void {
    for (const pump of [...this.pumps.values()]) {
      if (pump.nodeId !== event.nodeId || pump.tornDown) continue;
      const link = pump.stream ? wsStreamLinkOf(pump.stream) : null;
      if (pump.stream && !pump.failingOver && link !== event.from) {
        if (link === event.to) this.clearPendingSwitch(pump);
        continue;
      }
      pump.pendingSwitch = event;
      this.followPendingSwitch(pump);
    }
  }

  private followPendingSwitch(pump: ForwardPump): void {
    const event = pump.pendingSwitch;
    const stream = pump.stream;
    if (!event || !stream || pump.failingOver || pump.tornDown) return;
    if (wsStreamLinkOf(stream) === event.to || !this.stillLive(event)) {
      this.clearPendingSwitch(pump);
      return;
    }
    if (!migratable(pump)) return;
    const wait = pump.lastMigrateAt + STREAM_MIGRATE_COOLDOWN_MS - this.now();
    if (wait > 0 && event.urgent !== true) {
      this.armPendingTimer(pump, wait);
      return;
    }
    this.clearPendingSwitch(pump);
    pump.lastMigrateAt = this.now();
    this.log(
      `[mesh][stream] migrate stream=${pump.id} node=${pump.nodeId} ` +
        `from=${pump.boundTransport ?? event.fromTransport} to=${event.toTransport}`
    );
    pump.generation += 1;
    pump.streamAlive = false;
    try {
      stream.close(1000, PATH_SWITCH_CLOSE_REASON);
    } catch {}
    void this.failover(pump, { reason: PATH_SWITCH_CLOSE_REASON });
  }

  private stillLive(event: PathSwitchEvent): boolean {
    const live = this.deps.peers.liveLinkOf?.(event.nodeId);
    return live === undefined || live === event.to;
  }

  private armPendingTimer(pump: ForwardPump, ms: number): void {
    if (pump.pendingTimer) return;
    pump.pendingTimer = setTimeout(() => {
      pump.pendingTimer = null;
      this.followPendingSwitch(pump);
    }, ms);
    (pump.pendingTimer as { unref?: () => void }).unref?.();
  }

  private clearPendingSwitch(pump: ForwardPump): void {
    pump.pendingSwitch = null;
    if (pump.pendingTimer) clearTimeout(pump.pendingTimer);
    pump.pendingTimer = null;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private handleRemoteBytes(pump: ForwardPump, bytes: Uint8Array): void {
    pump.sawInbound = true;
    pump.deadOpens = 0;
    if (!pump.replay.hello) {
      pump.helloWait?.();
      pump.helloWait = null;
    }
    const noted = pump.replay.noteInbound(bytes);
    if (pump.resumeWait && pump.replay.isResumeReady()) {
      pump.resumeWait();
      pump.resumeWait = null;
    }
    if (noted.kind === wsBorsh.KIND_HELLO_S2C) {
      pump.helloWait?.();
      pump.helloWait = null;
      if (rejectStaleNodeStream(noted.peerUnsupported, pump, this)) return;
      if (pump.replay.helloForwarded) return;
      pump.replay.helloForwarded = true;
    }
    if (noted.kind === wsBorsh.KIND_DEVICE_CONNECTED && noted.deviceId) {
      if (pump.replay.connectedForwarded.has(noted.deviceId)) return;
      pump.replay.connectedForwarded.add(noted.deviceId);
    }
    this.sendToBrowser(pump, bytes);
    if (noted.kind === wsBorsh.KIND_HELLO_S2C) this.followPendingSwitch(pump);
  }

  sendToBrowser(pump: ForwardPump, bytes: Uint8Array): void {
    if (pump.browserClosed) return;
    if (pump.browserPaused) {
      if (!holdInbound(pump, bytes)) this.failPump(pump, STREAM_QUEUE_OVERFLOW_REASON);
      return;
    }
    let result: number | undefined;
    try {
      result = pump.ws.send(bytes);
    } catch {
      this.closePump(pump, { code: 1011, reason: 'forward-ws-closed' });
      return;
    }
    if (result === 0) {
      this.closePump(pump, { code: 1011, reason: 'forward-ws-closed' });
      return;
    }
    if (result === -1) {
      pump.browserPaused = true;
    }
  }

  private flushInbound(pump: ForwardPump): void {
    while (!pump.browserPaused && !pump.browserClosed && pump.inboundHold.length > 0) {
      const next = pump.inboundHold.shift();
      if (!next) break;
      pump.inboundHoldBytes = Math.max(0, pump.inboundHoldBytes - next.byteLength);
      this.sendToBrowser(pump, next);
    }
  }

  private async failover(
    pump: ForwardPump,
    info: { code?: number; reason?: string }
  ): Promise<void> {
    await this.runFailover(pump, info);
    this.followPendingSwitch(pump);
  }

  private async runFailover(
    pump: ForwardPump,
    info: { code?: number; reason?: string }
  ): Promise<void> {
    await runStreamFailover(
      {
        sleep: this.sleep,
        log: this.log,
        peers: this.deps.peers,
        streams: this.deps.streams,
        bindStream: (p, stream, transport) => this.bindStream(p as ForwardPump, stream, transport),
        discardStream: (p, stream) => this.discardStream(p as ForwardPump, stream),
        closePump: (p, closeInfo) => this.closePump(p as ForwardPump, closeInfo),
        sendToStream: (p, stream, bytes) => this.sendToStream(p as ForwardPump, stream, bytes),
        sendToBrowser: (p, bytes) => this.sendToBrowser(p as ForwardPump, bytes),
        flushQueue: (p) => this.flushQueue(p as ForwardPump),
      },
      pump,
      info
    );
  }

  private flushQueue(pump: ForwardPump): void {
    const queued = pump.queue.splice(0);
    pump.queuedAt.length = 0;
    pump.queueBytes = 0;
    const stream = pump.stream;
    if (!stream) return;
    for (const bytes of queued) {
      const out = pump.replay.rewriteQueuedFrame(bytes);
      if (out) this.sendToStream(pump, stream, out);
    }
  }

  private sendToStream(pump: ForwardPump, stream: OpenedWsStream, bytes: Uint8Array): void {
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(stream.send(bytes));
    } catch {
      this.onSendFailed(pump, stream);
      return;
    }
    void pending.then(undefined, () => this.onSendFailed(pump, stream));
  }

  private onSendFailed(pump: ForwardPump, stream: OpenedWsStream): void {
    if (pump.browserClosed || pump.stream !== stream) return;
    pump.streamAlive = false;
    try {
      stream.close(1011, 'send-failed');
    } catch {}
    if (pump.failingOver) return;
    void this.failover(pump, { code: 1011, reason: 'send-failed' });
  }

  private failPump(pump: ForwardPump, reason: string): void {
    this.closePump(pump, { code: 1011, reason });
  }

  /**
   * 整条转发流拆解。先作废 generation，再关上游，最后关浏览器。
   * 顺序反了的话，适配器同步 onClose 会把拆解当成链路抖动再开一轮 failover。
   */
  closePump(pump: ForwardPump, info: { code?: number; reason?: string }): void {
    if (pump.tornDown) return;
    pump.tornDown = true;
    pump.generation += 1;
    this.clearPendingSwitch(pump);
    const closeSocket = !pump.browserClosed;
    pump.browserClosed = true;
    pump.failingOver = false;
    pump.failoverAbort?.abort();
    pump.helloWait?.();
    pump.helloWait = null;
    pump.resumeWait?.();
    pump.resumeWait = null;
    const inflight = pump.inflight;
    const stream = pump.stream;
    pump.inflight = null;
    pump.stream = null;
    pump.streamAlive = false;
    if (inflight && inflight !== stream) inflight.close(info.code, info.reason);
    stream?.close(info.code, info.reason);
    this.pumps.delete(pump.ws);
    if (!closeSocket) return;
    try {
      pump.ws.close(info.code, info.reason);
    } catch {
      // socket already gone
    }
  }

  /** 还没看到入站帧就死了。failover 进行中由尝试循环计数，避免一死计两次。 */
  private noteSilentDeath(pump: ForwardPump): void {
    if (pump.failingOver || pump.sawInbound) return;
    pump.deadOpens += 1;
    if (pump.deadOpens < STREAM_FAILOVER_NO_HELLO_LIMIT) return;
    this.closePump(pump, { code: 1011, reason: 'failover-no-hello' });
  }

  private discardStream(pump: ForwardPump, stream: OpenedWsStream): void {
    if (pump.inflight === stream) pump.inflight = null;
    if (pump.stream === stream) {
      pump.stream = null;
      pump.streamAlive = false;
    }
    try {
      stream.close();
    } catch {}
  }
}

/** 首次握手完成（HELLO 已回到浏览器、对端支持 canonical 续流）才迁：否则会打断握手或续不上。 */
function migratable(pump: ForwardPump): boolean {
  const { replay } = pump;
  return Boolean(replay.hello) && replay.helloForwarded && replay.peerSupportsCanonical();
}

function holdInbound(pump: ForwardPump, bytes: Uint8Array): boolean {
  if (
    pump.inboundHold.length >= STREAM_QUEUE_MAX_FRAMES ||
    pump.inboundHoldBytes + bytes.byteLength > STREAM_QUEUE_MAX_BYTES
  ) {
    return false;
  }
  pump.inboundHold.push(bytes.slice());
  pump.inboundHoldBytes += bytes.byteLength;
  return true;
}

function enqueueFrame(pump: ForwardPump, bytes: Uint8Array): boolean {
  if (
    pump.queue.length >= STREAM_QUEUE_MAX_FRAMES ||
    pump.queueBytes + bytes.byteLength > STREAM_QUEUE_MAX_BYTES
  ) {
    return false;
  }
  pump.queue.push(bytes.slice());
  pump.queuedAt.push(Date.now());
  pump.queueBytes += bytes.byteLength;
  return true;
}

function toBytes(message: unknown): Uint8Array | null {
  if (message instanceof Uint8Array) return message;
  if (message instanceof ArrayBuffer) return new Uint8Array(message);
  if (ArrayBuffer.isView(message)) {
    return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  }
  return null;
}
