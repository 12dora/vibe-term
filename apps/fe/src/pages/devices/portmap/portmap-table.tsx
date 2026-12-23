// 映射列表：宽屏是表格，窄屏换成记录卡。行动作只有暂停 / 继续 / 删除，删除走二次确认。

import { useNarrowLayout } from '@/components/use-narrow-layout';
import { useTranslation } from 'react-i18next';

import { PortMapCardList } from './portmap-card-list';
import {
  ListenEndpoint,
  PortMapActions,
  type PortMapListProps,
  PortMapState,
  PortMapTraffic,
  targetNodeName,
} from './portmap-row-parts';

export function PortMapTable(props: PortMapListProps) {
  return useNarrowLayout() ? <PortMapCardList {...props} /> : <WidePortMapTable {...props} />;
}

function WidePortMapTable({ rows, options, busyId, onToggle, onDelete }: PortMapListProps) {
  const { t } = useTranslation();

  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-left text-xs" data-testid="portmap-table">
        <thead className="bg-muted/50 text-muted-foreground">
          <tr>
            <th className="px-2 py-1.5 font-medium">{t('devices.portmap.columns.name')}</th>
            <th className="px-2 py-1.5 font-medium">{t('devices.portmap.columns.listen')}</th>
            <th className="px-2 py-1.5 font-medium">{t('devices.portmap.columns.target')}</th>
            <th className="px-2 py-1.5 font-medium">{t('devices.portmap.columns.state')}</th>
            <th className="px-2 py-1.5 font-medium">{t('devices.portmap.columns.connections')}</th>
            <th className="w-[15rem] min-w-[15rem] px-2 py-1.5 font-medium">
              {t('devices.portmap.columns.traffic')}
            </th>
            <th className="px-2 py-1.5 font-medium text-right">
              {t('devices.portmap.columns.actions')}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {rows.map((row) => (
            <tr key={`${row.nodeId}:${row.id}`} data-testid={`portmap-row-${row.id}`}>
              <td className="max-w-32 truncate px-2 py-1.5" title={row.name || undefined}>
                {row.name}
              </td>
              <td className="px-2 py-1.5 font-mono">
                <ListenEndpoint row={row} />
              </td>
              <td className="px-2 py-1.5 font-mono">
                {targetNodeName(row, options)}:{row.targetPort}
              </td>
              <td className="px-2 py-1.5">
                <PortMapState row={row} />
              </td>
              <td className="px-2 py-1.5 tabular-nums">
                {row.activeConnections} / {row.totalConnections}
              </td>
              {/* 列宽 15rem 按最坏情形取（两个 11ch 读数 + 方向符号 + 间距 + 左右 px-2）。 */}
              <td className="w-[15rem] min-w-[15rem] px-2 py-1.5 tabular-nums">
                <PortMapTraffic row={row} />
              </td>
              <td className="px-2 py-1.5">
                <PortMapActions row={row} busyId={busyId} onToggle={onToggle} onDelete={onDelete} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
