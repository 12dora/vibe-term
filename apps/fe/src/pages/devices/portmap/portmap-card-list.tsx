// 映射列表在 sm 以下的版式：一条映射一张记录卡，testid 与宽表同一套。

import {
  RecordCard,
  RecordCardFacts,
  RecordCardList,
  RecordCardTitle,
} from '@/components/record-card';
import { useTranslation } from 'react-i18next';

import {
  ListenEndpoint,
  PortMapActions,
  type PortMapListProps,
  PortMapState,
  PortMapTraffic,
  targetNodeName,
} from './portmap-row-parts';

export function PortMapCardList({ rows, options, busyId, onToggle, onDelete }: PortMapListProps) {
  const { t } = useTranslation();
  return (
    <RecordCardList testId="portmap-table">
      {rows.map((row) => (
        <RecordCard key={`${row.nodeId}:${row.id}`} testId={`portmap-row-${row.id}`}>
          <RecordCardTitle
            actions={
              <PortMapActions row={row} busyId={busyId} onToggle={onToggle} onDelete={onDelete} />
            }
          >
            {row.name && (
              <span className="min-w-0 truncate font-medium" title={row.name}>
                {row.name}
              </span>
            )}
            <PortMapState row={row} />
          </RecordCardTitle>
          <RecordCardFacts label={t('devices.portmap.columns.listen')}>
            <span className="break-all font-mono">
              <ListenEndpoint row={row} />
            </span>
          </RecordCardFacts>
          <RecordCardFacts label={t('devices.portmap.columns.target')}>
            <span className="break-all font-mono">
              {targetNodeName(row, options)}:{row.targetPort}
            </span>
          </RecordCardFacts>
          <RecordCardFacts label={t('devices.portmap.columns.connections')}>
            <span className="tabular-nums">
              {row.activeConnections} / {row.totalConnections}
            </span>
          </RecordCardFacts>
          <RecordCardFacts label={t('devices.portmap.columns.traffic')}>
            <span className="tabular-nums">
              <PortMapTraffic row={row} compact />
            </span>
          </RecordCardFacts>
        </RecordCard>
      ))}
    </RecordCardList>
  );
}
