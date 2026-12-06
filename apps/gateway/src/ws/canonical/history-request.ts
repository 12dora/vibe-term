import { wsBorsh } from '@vibeterm/shared';

import {
  type PaneHistoryCursor,
  PaneHistoryCursorError,
  type PaneHistoryPage,
} from '../../tmux-client/pane-history-reader';
import type { CanonicalPaneStream } from './pane-stream';
import type { CanonicalShareGuard } from './share-guard';
import type { CanonicalTransactionSender } from './transaction-sender';
import { CANONICAL_MAX_HISTORY_PAGE_BYTES, type ResolvedTarget } from './types';

export interface CanonicalHistoryRequest {
  requestId: Uint8Array;
  beforeCursor: PaneHistoryCursor | null;
  byteLimit: number;
}

export interface CanonicalHistoryDeps {
  sender: CanonicalTransactionSender;
  stream: CanonicalPaneStream;
  shareGuard: CanonicalShareGuard;
}

export async function serveCanonicalHistory(
  deps: CanonicalHistoryDeps,
  target: ResolvedTarget,
  command: CanonicalHistoryRequest
): Promise<void> {
  const { sender, stream, shareGuard } = deps;
  const byteLimit = Math.min(command.byteLimit, CANONICAL_MAX_HISTORY_PAGE_BYTES);
  if (byteLimit === 0) {
    sender.sendError(
      command.requestId,
      wsBorsh.ERROR_INVALID_FRAME,
      'history byte limit is zero',
      false
    );
    return;
  }
  let page: PaneHistoryPage | null;
  try {
    page = await target.device.runtime.readPaneHistory(
      target.pane.paneId,
      command.beforeCursor,
      byteLimit
    );
  } catch (error) {
    if (error instanceof PaneHistoryCursorError) {
      sender.sendError(command.requestId, wsBorsh.ERROR_TMUX_NOT_READY, error.message, true);
      return;
    }
    throw error;
  }
  if (!page || !shareGuard.allowsPane(target.device.deviceId, target.pane.paneId)) {
    sender.sendError(
      command.requestId,
      wsBorsh.ERROR_TMUX_TARGET_NOT_FOUND,
      'pane not found',
      false
    );
    return;
  }
  if (
    !sender.sendHistoryTransaction(target.target, command.requestId, page, (key) =>
      stream.flushPaneDataBatch(key)
    )
  ) {
    stream.sendOrQueueStreamGap(wsBorsh.SOURCE_GAP_REASON_CACHE_EVICTED);
  }
}
