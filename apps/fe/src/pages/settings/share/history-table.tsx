// 已结束的分享：回放日志与删除记录。删除会连日志一起删，走二次确认。
// 历史是节点本地的记录，这张表只出当前节点的（多节点时表上方另有一行说明）。

import { useNarrowLayout } from '@/components/use-narrow-layout';
import { useTranslation } from 'react-i18next';
import { WideTableScroll, stickyActionColumn } from '../components/wide-table';
import { ShareHistoryCardList } from './share-card-lists';
import {
  absoluteTimeText,
  durationText,
  endReasonText,
  logSizeText,
  relativePastText,
  shareTerminalText,
} from './share-format';
import { HistoryActions } from './share-row-parts';
import type { ShareRow } from './share-rows';
import { shareRowKey } from './share-rows';
import { EmptyRow, Td, Th, TimeCell } from './table-parts';

export interface HistoryTableProps {
  shares: ShareRow[];
  now: number;
  busyRowKey: string | null;
  deviceName: (row: ShareRow) => string | null;
  onReplay: (row: ShareRow) => void;
  onDelete: (row: ShareRow) => void;
}

export function ShareHistoryTable(props: HistoryTableProps) {
  const narrow = useNarrowLayout();
  if (narrow) return <ShareHistoryCardList {...props} />;
  return <ShareHistoryWideTable {...props} />;
}

function ShareHistoryWideTable({
  shares,
  now,
  busyRowKey,
  deviceName,
  onReplay,
  onDelete,
}: HistoryTableProps) {
  const { t } = useTranslation();
  return (
    <WideTableScroll>
      <table className="w-full min-w-[48rem] text-xs" data-testid="share-history-table">
        <thead className="text-muted-foreground">
          <tr className="border-b border-border">
            <Th>{t('settings.share.history.columns.name')}</Th>
            <Th>{t('settings.share.history.columns.terminal')}</Th>
            <Th>{t('settings.share.history.columns.ended')}</Th>
            <Th>{t('settings.share.history.columns.duration')}</Th>
            <Th>{t('settings.share.history.columns.log')}</Th>
            <Th className={stickyActionColumn}>{t('settings.share.history.columns.actions')}</Th>
          </tr>
        </thead>
        <tbody>
          {shares.map((share) => (
            <HistoryRow
              key={shareRowKey(share)}
              share={share}
              now={now}
              busy={busyRowKey === shareRowKey(share)}
              deviceName={deviceName(share)}
              onReplay={onReplay}
              onDelete={onDelete}
            />
          ))}
          {shares.length === 0 && (
            <EmptyRow colSpan={6} testId="share-history-empty">
              {t('settings.share.history.empty')}
            </EmptyRow>
          )}
        </tbody>
      </table>
    </WideTableScroll>
  );
}

function HistoryRow({
  share,
  now,
  busy,
  deviceName,
  onReplay,
  onDelete,
}: {
  share: ShareRow;
  now: number;
  busy: boolean;
  deviceName: string | null;
  onReplay: (row: ShareRow) => void;
  onDelete: (row: ShareRow) => void;
}) {
  const { t } = useTranslation();
  return (
    <tr
      className="border-b border-border/60 last:border-0 hover:bg-muted/40"
      data-testid={`share-history-row-${share.id}`}
    >
      <Td className="max-w-48 truncate" title={share.name}>
        {share.name}
      </Td>
      <Td className="max-w-56 truncate" title={shareTerminalText(share, deviceName)}>
        {shareTerminalText(share, deviceName)}
      </Td>
      <Td>
        <span className="flex items-center gap-1.5">
          {endReasonText(t, share.endReason)}
          <span className="text-muted-foreground">
            <TimeCell
              text={relativePastText(t, share.endedAt ?? share.createdAt, now)}
              title={absoluteTimeText(share.endedAt)}
            />
          </span>
        </span>
      </Td>
      <Td>{durationText(share, now)}</Td>
      <Td testId={`share-log-size-${share.id}`}>{logSizeText(t, share)}</Td>
      <Td className={stickyActionColumn}>
        <div className="flex items-center gap-1">
          <HistoryActions share={share} busy={busy} onReplay={onReplay} onDelete={onDelete} />
        </div>
      </Td>
    </tr>
  );
}
