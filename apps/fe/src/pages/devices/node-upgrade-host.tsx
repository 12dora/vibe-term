// 设备页的升级控制器：与设置页同一套 `useNodeUpgrade` 与确认框，结果发布给卡片与工具栏。
// 单独成一个 chunk，页面画完后才加载。

import {
  MESH_NODES_STALE_MS,
  getMeshNodesState,
  mergeNodes,
  refreshMeshNodes,
  useMeshNodes,
} from '@/node/mesh-nodes';
import { UpgradeConfirmDialog } from '@/node/upgrade/upgrade-confirm-dialog';
import { useNodeUpgrade } from '@/node/upgrade/use-node-upgrade-controller';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { nodeUpgradeSnapshot, upgradableRows, upgradeAnnouncements } from './node-upgrade-model';
import { EMPTY_UPGRADE_SNAPSHOT, type NodeUpgradeStore } from './node-upgrade-store';

export interface NodeUpgradeHostProps {
  store: NodeUpgradeStore;
}

export function NodeUpgradeHost({ store }: NodeUpgradeHostProps) {
  const { t } = useTranslation();
  const { nodes, entryNodeId, pendingMemberIds, refresh } = useMeshNodes();
  const rows = useMemo(
    () => mergeNodes(nodes, { entryNodeId, pendingMemberIds }),
    [nodes, entryNodeId, pendingMemberIds]
  );
  const upgrade = useNodeUpgrade(rows, refresh);

  // 版本号只走 REST，兜底轮询五分钟一次：列表旧了就先补拉，免得拿旧版本号说「可更新」
  useEffect(() => {
    const { loadedAt } = getMeshNodesState();
    if (loadedAt !== null && Date.now() - loadedAt >= MESH_NODES_STALE_MS) void refreshMeshNodes();
  }, []);

  useEffect(() => {
    const targets = upgradableRows(rows);
    const withRow = (action: (row: (typeof rows)[number]) => void) => (nodeId: string) => {
      const row = targets.find((item) => item.id === nodeId);
      if (row) action(row);
    };
    store.publish(nodeUpgradeSnapshot(targets, upgrade, t), {
      start: withRow(upgrade.start),
      cancel: withRow(upgrade.cancel),
      startAll: () => upgrade.startAll(targets),
    });
  });
  useEffect(() => () => store.publish(EMPTY_UPGRADE_SNAPSHOT, null), [store]);

  return (
    <>
      <UpgradeConfirmDialog upgrade={upgrade} />
      <output className="sr-only" aria-live="polite" aria-atomic="false">
        {upgradeAnnouncements(upgradableRows(rows), upgrade, t).map(({ id, text }) => (
          <span key={id}>{text}</span>
        ))}
      </output>
    </>
  );
}
