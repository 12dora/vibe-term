import { LinkMux, type LinkMuxOptions } from './mux';
import {
  type ByteTransport,
  type ByteTransportFlow,
  type LinkCloseInfo,
  type LinkCtl,
  LinkError,
  type LinkSession,
  type LinkStream,
} from './types';

export interface ServerSocketAdapter {
  send(bytes: Uint8Array): number;
  close(code?: number, reason?: string): void;
  onMessage(cb: (bytes: Uint8Array) => void): void;
  onClose(cb: (reason?: string) => void): void;
  onDrain(cb: () => void): void;
  /** 底层 socket 当前已缓冲未发出的字节数（Bun `getBufferedAmount()`）；缺省时只能靠 drain 事件恢复。 */
  bufferedAmount?(): number;
}

export type WebSocketTransportInput = WebSocket | ServerSocketAdapter;

const WS_OPEN = 1;
const CLIENT_HIGH_WATER = 4 * 1024 * 1024;
const CLIENT_LOW_WATER = 1 * 1024 * 1024;
const CLIENT_POLL_MS = 16;
/** Matches gateway `Bun.serve` `websocket.backpressureLimit` (`closeOnBackpressureLimit: true`). */
export const SERVER_WS_BACKPRESSURE_LIMIT = 1024 * 1024;

function isServerSocketAdapter(value: WebSocketTransportInput): value is ServerSocketAdapter {
  return (
    typeof (value as ServerSocketAdapter).onDrain === 'function' &&
    typeof (value as ServerSocketAdapter).onMessage === 'function'
  );
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

type QueueItem = {
  bytes: Uint8Array;
  urgent: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
};

type QueuedTransportHooks = {
  kind: 'client' | 'server';
  send: (bytes: Uint8Array) => number | undefined;
  bufferedAmount?: () => number;
  onDrain?: (cb: () => void) => void;
  close: (code?: number, reason?: string) => void;
  onMessage: (cb: (bytes: Uint8Array) => void) => void;
  onClose: (cb: (reason?: string) => void) => void;
  isOpen: () => boolean;
  onOpen?: (cb: () => void) => void;
};

function callEach<T extends unknown[]>(cbs: Array<(...args: T) => void>, ...args: T): void {
  for (const cb of cbs) {
    try {
      cb(...args);
    } catch {
      // listener errors must not break the transport
    }
  }
}

function canSend(item: QueueItem | undefined, paused: boolean): item is QueueItem {
  return item !== undefined && (!paused || item.urgent);
}

/** 一次性「可写」等待者：暂停 / 未打开时靠恢复路径的 pump() 通知，其余情况按 CLIENT_POLL_MS 轮询。 */
class WritableWaiters {
  private readonly cbs: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly writable: () => boolean,
    private readonly canPoll: () => boolean
  ) {}

  add(cb: () => void): void {
    this.cbs.push(cb);
    this.notify();
  }

  notify(): void {
    if (this.cbs.length === 0) return;
    if (this.writable()) {
      this.fire();
      return;
    }
    if (this.timer !== null || !this.canPoll()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.notify();
    }, CLIENT_POLL_MS);
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.fire();
  }

  private fire(): void {
    callEach(this.cbs.splice(0));
  }
}

function createQueuedTransport(hooks: QueuedTransportHooks): ByteTransport {
  const queue: QueueItem[] = [];
  const dataCbs: Array<(bytes: Uint8Array) => void> = [];
  const closeCbs: Array<(reason?: string) => void> = [];
  let pumping = false;
  let paused = false;
  let closed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let opened = hooks.isOpen();
  let serverQueued = 0;
  // 服务端 JS 之下的缓冲本就受 1 MiB 硬上限约束；客户端把普通帧压在低水位以下。
  const idle = () => !closed && opened && !paused && queue.length === 0;
  const writable = () =>
    idle() && (hooks.kind === 'server' || (hooks.bufferedAmount?.() ?? 0) < CLIENT_LOW_WATER);
  const waiters = new WritableWaiters(writable, idle);

  const rejectQueue = (err: Error) => {
    for (const item of queue) item.reject(err);
    queue.length = 0;
  };

  const finishClose = (reason: string) => {
    if (closed) return;
    closed = true;
    paused = false;
    serverQueued = 0;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    rejectQueue(new LinkError('closed', reason));
    waiters.stop();
    callEach(closeCbs, reason);
  };

  const fail = (reason: string) => {
    if (closed) return;
    finishClose(reason);
    try {
      hooks.close(1000, reason);
    } catch {
      // already closed
    }
  };

  const scheduleClientPoll = () => {
    if (pollTimer !== null || closed) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (closed) return;
      const buffered = hooks.bufferedAmount?.() ?? 0;
      if (buffered < CLIENT_LOW_WATER) {
        paused = false;
        void pump();
      } else {
        scheduleClientPoll();
      }
    }, CLIENT_POLL_MS);
  };

  // 服务端主动暂停（还没让 Bun 见到背压）时不会有 drain 事件，必须自己轮询恢复：
  // 有 bufferedAmount 就看真实缓冲，没有就按上一轮已排队量清零后重试（send 返回值仍是兜底）。
  const scheduleServerPoll = () => {
    if (pollTimer !== null || closed) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (closed || !paused) return;
      const buffered = hooks.bufferedAmount?.() ?? 0;
      if (buffered < SERVER_WS_BACKPRESSURE_LIMIT / 2) {
        serverQueued = buffered;
        paused = false;
        pump();
      } else {
        scheduleServerPoll();
      }
    }, CLIENT_POLL_MS);
  };

  const serverBuffered = () => hooks.bufferedAmount?.() ?? serverQueued;

  // 暂停只拦普通帧；紧急帧总在普通帧之前，照发（服务端仍按 1 MiB 检查）。
  const pump = () => {
    if (pumping || closed) return;
    pumping = true;
    try {
      while (queue.length > 0 && !closed && opened) {
        const item = queue[0];
        if (!canSend(item, paused)) break;
        if (hooks.kind === 'server') {
          const buffered = serverBuffered();
          if (buffered > 0 && buffered + item.bytes.byteLength > SERVER_WS_BACKPRESSURE_LIMIT) {
            paused = true;
            scheduleServerPoll();
            break;
          }
        }
        queue.shift();
        let result: number | undefined;
        try {
          result = hooks.send(item.bytes);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'ws send failed';
          item.reject(err instanceof Error ? err : new LinkError('closed', message));
          fail(message);
          return;
        }
        if (hooks.kind === 'server') {
          if (result === 0) {
            item.reject(new LinkError('closed', 'websocket send discarded'));
            fail('websocket send discarded');
            return;
          }
          serverQueued += item.bytes.byteLength;
          if (result === -1) {
            // Bun 已见到背压，drain 必然到来，不需要轮询抢先恢复。
            paused = true;
          } else if (serverBuffered() >= SERVER_WS_BACKPRESSURE_LIMIT) {
            paused = true;
            scheduleServerPoll();
          }
        } else if ((hooks.bufferedAmount?.() ?? 0) > CLIENT_HIGH_WATER) {
          paused = true;
          scheduleClientPoll();
        }
        item.resolve();
      }
    } finally {
      pumping = false;
    }
    waiters.notify();
  };

  hooks.onMessage((bytes) => {
    if (closed) return;
    for (const cb of dataCbs) cb(bytes);
  });
  hooks.onClose((reason) => {
    finishClose(reason ?? 'ws-closed');
  });
  hooks.onDrain?.(() => {
    if (closed) return;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    serverQueued = 0;
    paused = false;
    pump();
  });
  hooks.onOpen?.(() => {
    opened = true;
    pump();
  });

  const enqueue = (bytes: Uint8Array, urgent: boolean): Promise<void> => {
    if (closed) return Promise.reject(new LinkError('closed', 'websocket is closed'));
    return new Promise<void>((resolve, reject) => {
      // 紧急帧排在已排队的普通帧之前；已交给 socket 的帧在 send 前就已出队。
      const at = urgent ? queue.findIndex((queued) => !queued.urgent) : -1;
      const item = { bytes: bytes.slice(), urgent, resolve, reject };
      queue.splice(at < 0 ? queue.length : at, 0, item);
      pump();
    });
  };

  const flow: ByteTransportFlow = {
    writable,
    onWritable: (cb) => (closed ? cb() : waiters.add(cb)),
    sendUrgent: (bytes) => enqueue(bytes, true),
  };
  return {
    send: (bytes: Uint8Array): Promise<void> => enqueue(bytes, false),
    flow,
    onData: (cb) => void dataCbs.push(cb),
    onClose: (cb) => void closeCbs.push(cb),
    close: (reason?: string) => fail(reason ?? 'closed'),
  };
}

export function createClientWebSocketTransport(ws: WebSocket): ByteTransport {
  if (ws.binaryType !== undefined) {
    ws.binaryType = 'arraybuffer';
  }
  return createQueuedTransport({
    kind: 'client',
    send: (bytes) => {
      ws.send(bytes);
      return undefined;
    },
    bufferedAmount: () => ws.bufferedAmount,
    close: (code, reason) => {
      ws.close(code, reason);
    },
    onMessage: (cb) => {
      ws.addEventListener('message', (ev) => {
        const bytes = toUint8Array((ev as MessageEvent).data);
        if (bytes) cb(bytes);
      });
    },
    onClose: (cb) => {
      ws.addEventListener('close', (ev) => {
        cb((ev as CloseEvent).reason || 'ws-closed');
      });
    },
    isOpen: () => ws.readyState === WS_OPEN,
    onOpen: (cb) => {
      if (ws.readyState === WS_OPEN) return;
      ws.addEventListener('open', () => cb());
    },
  });
}

export function createServerSocketTransport(adapter: ServerSocketAdapter): ByteTransport {
  return createQueuedTransport({
    kind: 'server',
    send: (bytes) => adapter.send(bytes),
    close: (code, reason) => adapter.close(code, reason),
    onMessage: (cb) => adapter.onMessage(cb),
    onClose: (cb) => adapter.onClose(cb),
    onDrain: (cb) => adapter.onDrain(cb),
    ...(adapter.bufferedAmount ? { bufferedAmount: () => adapter.bufferedAmount?.() ?? 0 } : {}),
    isOpen: () => true,
  });
}

export function websocketTransport(socket: WebSocketTransportInput): ByteTransport {
  return isServerSocketAdapter(socket)
    ? createServerSocketTransport(socket)
    : createClientWebSocketTransport(socket);
}

export type WebSocketLinkOptions = {
  role: LinkMuxOptions['role'];
  streamWindow?: number;
  maxFramePayload?: number;
  maxLinkUnacked?: number;
  logContext?: LinkMuxOptions['logContext'];
};

export class WebSocketLink implements LinkSession {
  private readonly mux: LinkMux;

  constructor(socket: WebSocketTransportInput, opts: WebSocketLinkOptions) {
    this.mux = new LinkMux(websocketTransport(socket), opts);
  }

  get ctl(): LinkCtl {
    return this.mux.ctl;
  }

  get lastFrameAt(): number {
    return this.mux.lastFrameAt;
  }

  get closed(): Promise<LinkCloseInfo> {
    return this.mux.closed;
  }

  openStream(openPayload: Uint8Array): Promise<LinkStream> {
    return this.mux.openStream(openPayload);
  }

  onStream(cb: (stream: LinkStream) => void): void {
    this.mux.onStream(cb);
  }

  close(reason?: string): void {
    this.mux.close(reason);
  }

  stats(): ReturnType<LinkMux['stats']> {
    return this.mux.stats();
  }
}
