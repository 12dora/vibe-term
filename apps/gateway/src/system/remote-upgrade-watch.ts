import { UPGRADE_CANCELLED, withTimeout } from '@vibeterm/shared';
import {
  type NodeUpgradeStatusQuery,
  consumeBoundedBody,
  fetchNodeUpgradeStatus,
  parseJsonObject,
} from './remote-upgrade-io';

/** 与前端轮询升级状态的节奏一致。 */
const POLL_MS = 2_000;

type SelfDownloadSighting =
  | { kind: 'downloading' }
  | { kind: 'unknown' }
  | { kind: 'left' }
  | { kind: 'failed'; error: string };

export type SelfDownloadWatchPolicy = {
  /** 节点状态不带字节进度，停在下载阶段超过这个时长即视为停滞。 */
  stallMs: number;
  canCancel: boolean;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

type SelfDownloadWatch = NodeUpgradeStatusQuery &
  SelfDownloadWatchPolicy & {
    version: string;
    signal: AbortSignal;
  };

/**
 * 节点接手自下载后继续盯着，直到它离开下载阶段。
 * 返回失败原因表示应改走下一通道；返回 `null` 表示已交出（含用户取消）。
 */
export async function watchNodeSelfDownload(input: SelfDownloadWatch): Promise<string | null> {
  const deadline = input.now() + input.stallMs;
  let last: SelfDownloadSighting = { kind: 'unknown' };
  while (input.now() < deadline) {
    await input.sleep(POLL_MS, input.signal).catch(() => {});
    if (input.signal.aborted) return null;
    last = await sightNodeDownload(input);
    if (input.signal.aborted || last.kind === 'left') return null;
    if (last.kind === 'failed') return last.error;
  }
  if (last.kind !== 'downloading' || !input.canCancel) return null;
  // 节点还在下载时会拒收推来的包，必须先让它停下。
  const stopped = await stopNodeDownload(input);
  return stopped && !input.signal.aborted ? 'timeout' : null;
}

async function sightNodeDownload(input: SelfDownloadWatch): Promise<SelfDownloadSighting> {
  try {
    const { status, text } = await fetchNodeUpgradeStatus(input);
    if (status >= 500) return { kind: 'unknown' };
    if (status < 200 || status >= 300) return { kind: 'left' };
    const body = parseJsonObject(text);
    return body ? classifyNodeStatus(body, input.version) : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

function classifyNodeStatus(body: Record<string, unknown>, version: string): SelfDownloadSighting {
  // 下载失败时节点会清空 targetVersion，只有明确指向别的版本才算与本作业无关。
  if (typeof body.targetVersion === 'string' && body.targetVersion !== version) {
    return { kind: 'left' };
  }
  if (body.state === 'downloading') return { kind: 'downloading' };
  const error = typeof body.error === 'string' ? body.error : '';
  if (body.state === 'idle' && error && error !== UPGRADE_CANCELLED) {
    return { kind: 'failed', error };
  }
  return { kind: 'left' };
}

async function stopNodeDownload(input: SelfDownloadWatch): Promise<boolean> {
  try {
    const res = await withTimeout(
      input.forward.forwardAuthorizedHttp(input.req, {
        nodeId: input.nodeId,
        method: 'DELETE',
        path: '/api/system/upgrade',
        signal: input.signal,
      }),
      input.timeoutMs,
      'cancel timeout'
    );
    await consumeBoundedBody(res);
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}
