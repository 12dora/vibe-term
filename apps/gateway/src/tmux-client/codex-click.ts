import { isCodexCommand } from '@vibeterm/shared';
import type { DeviceSessionRuntimeConnection } from './device-session-runtime';
import type { InputCompletion } from './input-submission';
import type { MouseSequence } from './mouse-sequence';

export function writePaneInput(
  connection: DeviceSessionRuntimeConnection,
  paneId: string,
  bytes: Uint8Array,
  ...completion: InputCompletion
) {
  if (connection.sendInputBytes) return connection.sendInputBytes(paneId, bytes, ...completion);
  return connection.sendInput(paneId, new TextDecoder().decode(bytes), ...completion);
}

// 未启用鼠标跟踪的 Codex 部分版本忽略侧聊标签上的点击。
// 只在真实首行的唯一关闭按钮上使用「焦点右移 → 关闭标签」。
export function isSideChatClose(header: string, column: number): boolean {
  const start = header.lastIndexOf('│') + 1;
  const match = /^ [^│×]+ +× +\+ +› *$/u.exec(header.slice(start));
  if (!match) return false;
  return Bun.stringWidth(header.slice(0, header.lastIndexOf('×'))) + 1 === column;
}

/** 将同一条消息中首行同格的单击作为一项排队，关闭或取消时不留下孤立的抬起事件。 */
export function pairHeaderClick(data: Uint8Array, reports: MouseSequence[]): MouseSequence[] {
  const [down, up] = reports;
  if (
    reports.length !== 2 ||
    !down?.sgrLeftClick ||
    !up?.sgrLeftClick ||
    down.kind !== 'press' ||
    up.kind !== 'release'
  )
    return reports;
  const press = new TextDecoder().decode(down.bytes.subarray(1));
  const match = /^\[<0;(\d+);1M$/.exec(press);
  if (!match || new TextDecoder().decode(up.bytes.subarray(1)) !== `${press.slice(0, -1)}m`)
    return reports;
  return [{ ...down, bytes: data.slice(), headerColumn: Number(match[1]) }];
}

export async function resolveCodexHeaderClick(
  connection: Pick<DeviceSessionRuntimeConnection, 'getPaneInfo' | 'capturePaneText'>,
  id: string,
  bytes: Uint8Array,
  column: number
): Promise<Uint8Array | null> {
  try {
    const text = await connection.capturePaneText(id);
    const pane = await connection.getPaneInfo(id);
    if (!pane.alternateScreen || !isCodexCommand(pane.currentCommand)) return null;
    if (!isSideChatClose(text.split('\n', 1)[0] ?? '', column)) return bytes;
    return new TextEncoder().encode('\x18l\x18w');
  } catch {
    return null;
  }
}
