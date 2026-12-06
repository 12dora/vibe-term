import { readU32LE } from './codec';
import { CTL_STREAM_ID, FRAME_HEADER_SIZE, FrameOp } from './types';

/**
 * 紧急帧：ctl 流上的任何帧，或 WINDOW / RST / END。三种 peer 传输（DC / ws-secure / relay）
 * 都让它们越过本地已排队的普通数据；只改本端发送顺序，线格式不变。
 */
export function isUrgentFrameHeader(streamId: number, op: number): boolean {
  if (streamId === CTL_STREAM_ID) return true;
  return op === FrameOp.WINDOW || op === FrameOp.RST || op === FrameOp.END;
}

/** 按一条编码好的 mux 帧判断；不足 5 字节（读不出 op）按紧急处理，与 DC 原行为一致。 */
export function isUrgentMuxFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return true;
  return isUrgentFrameHeader(readU32LE(bytes, 0), bytes[4] ?? 0);
}

/** 完整 mux 帧头且落在 ctl 流上。 */
export function isCtlStreamFrame(bytes: Uint8Array): boolean {
  return bytes.byteLength >= FRAME_HEADER_SIZE && readU32LE(bytes, 0) === CTL_STREAM_ID;
}
