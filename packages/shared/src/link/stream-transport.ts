import type { ByteTransport, LinkStream, StreamChunk } from './types';

/**
 * 中转载体上的流控：普通帧只在能立刻占到信用、且没有普通写在途时才算可写；紧急帧走流的
 * 优先写，动用预留信用，不排在普通写链后面。
 */
function streamFlow(stream: LinkStream, isClosed: () => boolean) {
  stream.reservePriorityCredit?.();
  let normalBusy = 0;
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const cb of waiters.splice(0)) cb();
  };
  stream.onSendWindowCredit?.(notify);
  const writable = (bytes = 0) =>
    !isClosed() &&
    normalBusy === 0 &&
    ((stream.normalSendCredit ?? bytes) >= bytes || (stream.outstandingBytes ?? 0) === 0);
  return {
    notify,
    writable,
    onWritable: (cb: () => void) => (isClosed() ? cb() : void waiters.push(cb)),
    sendUrgent: (bytes: Uint8Array) => stream.write(bytes, { priority: true }),
    sendNormal: (bytes: Uint8Array) => {
      normalBusy += 1;
      return stream.write(bytes).finally(() => {
        normalBusy -= 1;
        notify();
      });
    },
  };
}

/** 把一条 mux 流当作字节载体（中转 relay 上的 SecureChannel 内层）。 */
export function byteTransportFromStream(stream: LinkStream): ByteTransport {
  let reading = false;
  const dataCbs: Array<(bytes: Uint8Array) => void> = [];
  const closeCbs: Array<(reason?: string) => void> = [];
  let closed = false;
  const flow = streamFlow(stream, () => closed);
  const fireClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    flow.notify();
    for (const cb of closeCbs) cb(reason);
  };

  const pumpReads = async (reader: ReadableStreamDefaultReader<StreamChunk>) => {
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        for (const cb of dataCbs) cb(r.value.bytes);
      }
    } catch {
      // stream aborted
    } finally {
      fireClose('stream-closed');
    }
  };
  const startRead = () => {
    if (reading) return;
    reading = true;
    void pumpReads(stream.readable.getReader());
  };

  stream.onAbort(() => fireClose('stream-aborted'));
  void stream.closed.then((info) => fireClose(info.message ?? info.reason));

  return {
    send: (bytes) => flow.sendNormal(bytes),
    flow,
    onData(cb) {
      dataCbs.push(cb);
      startRead();
    },
    onClose(cb) {
      closeCbs.push(cb);
    },
    close(reason) {
      if (closed) return;
      closed = true;
      flow.notify();
      stream.reset(reason);
    },
  };
}
