// 升级控制器 → 设备页要显示的状态。能不能升、升到哪个版本与设置页的节点表同一把尺子。

import { isUninstallRunning } from '@/node/merge-nodes';
import type { NodeRow } from '@/node/mesh-nodes';
import type { NodeUpgradeController } from '@/node/upgrade/types';
import { type Translate, isAtLatest, isBatchEligible } from '@/node/upgrade/upgrade-batch';
import {
  canCancelUpgrade,
  isUpgradeBusy,
  upgradePhaseLabel,
  upgradePhaseShortText,
  upgradePhaseText,
} from '@/node/upgrade/upgrade-phase';
import type {
  NodeUpgradeSnapshot,
  NodeUpgradeSummary,
  NodeUpgradeView,
} from './node-upgrade-store';

export type UpgradeState = Pick<
  NodeUpgradeController,
  'latest' | 'entryOf' | 'batch' | 'eligibleCount' | 'anyRunning' | 'restoring' | 'restoringIds'
>;

/** 设置页同样不让待批准与正在卸载的行参加批量。 */
export function upgradableRows(rows: readonly NodeRow[]): NodeRow[] {
  return rows.filter((row) => row.pending !== true && !isUninstallRunning(row));
}

function runningView(entry: ReturnType<UpgradeState['entryOf']>, t: Translate): NodeUpgradeView {
  const { phase, transfer, cancelling } = entry;
  return {
    kind: 'running',
    text: upgradePhaseShortText(t, phase, transfer) ?? '',
    detail: upgradePhaseText(t, phase, transfer) ?? '',
    cancel: cancelling ? 'cancelling' : canCancelUpgrade(phase) ? 'allowed' : null,
  };
}

export function nodeUpgradeView(
  row: NodeRow,
  upgrade: UpgradeState,
  t: Translate
): NodeUpgradeView | null {
  const entry = upgrade.entryOf(row.id);
  if (isUpgradeBusy(entry.phase)) return runningView(entry, t);
  const version = upgrade.latest?.latestVersion ?? null;
  const restoring = upgrade.restoringIds.has(row.id);
  const eligible = isBatchEligible(row, version);
  const failed = entry.phase === 'failed' && !isAtLatest(row.version, version);
  if (failed && entry.error) {
    return {
      kind: 'failed',
      error: entry.error,
      retryable: eligible && !restoring && !upgrade.batch.running,
    };
  }
  // 还没问清它是否正在升级：先不给按钮，免得「可更新」闪一下又变成进度
  if (!eligible || restoring) return null;
  return {
    kind: 'available',
    hint: t('nodes.upgrade.hint', { version }),
    disabled: upgrade.batch.running,
  };
}

/**
 * 念给读屏软件的每台一句：只写到阶段，进度数字变化不重念。成功由提示条播报。
 */
export function upgradeAnnouncements(
  rows: NodeRow[],
  upgrade: UpgradeState,
  t: Translate
): { id: string; text: string }[] {
  return rows.flatMap(({ id, name, version }) => {
    const { phase, transfer } = upgrade.entryOf(id);
    const failed =
      phase === 'failed' && !isAtLatest(version, upgrade.latest?.latestVersion ?? null);
    const text = failed ? t('nodes.upgrade.failedTag') : upgradePhaseLabel(t, phase, transfer);
    return text ? [{ id, text: `${name} ${text}` }] : [];
  });
}

function upgradeSummary(rows: NodeRow[], upgrade: UpgradeState, t: Translate): NodeUpgradeSummary {
  const blocked = upgrade.anyRunning
    ? t('nodes.upgrade.allBusy')
    : upgrade.restoring
      ? t('nodes.upgrade.restoring')
      : null;
  return { eligible: upgrade.eligibleCount(rows), blockedHint: blocked, ...upgrade.batch };
}

export function nodeUpgradeSnapshot(
  rows: NodeRow[],
  upgrade: UpgradeState,
  t: Translate
): NodeUpgradeSnapshot {
  return {
    views: new Map(
      rows.flatMap((row) => {
        const view = nodeUpgradeView(row, upgrade, t);
        return view ? [[row.id, view] as const] : [];
      })
    ),
    summary: upgradeSummary(rows, upgrade, t),
  };
}
