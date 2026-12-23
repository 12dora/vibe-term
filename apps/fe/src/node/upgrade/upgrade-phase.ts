// 升级阶段 → 界面：是否在跑、能否停止、进度文案。节点表的按钮与设备卡片的标签共用。

import { formatBytesFixed, formatBytesPair } from '@vibeterm/api-client';
import type { NodeUpgradeEntry, NodeUpgradePhase, NodeUpgradeTransfer } from './types';
import type { Translate } from './upgrade-batch';

export function isUpgradeBusy(phase: NodeUpgradePhase): boolean {
  return phase !== 'idle' && phase !== 'done' && phase !== 'failed';
}

/**
 * 下载阶段（含刚发出请求的 `pending`）可以打断；进到安装 / 重启就不行——半路掐掉安装会留下
 * 一台装坏的机器。
 */
export function canCancelUpgrade(phase: NodeUpgradePhase): boolean {
  return phase === 'pending' || phase === 'downloading';
}

type DescribeTransfer = (transfer: NodeUpgradeTransfer) => string;

/** 阶段 → 按钮上的进度文案；静止阶段没有文案。 */
export function upgradePhaseText(
  t: Translate,
  phase: NodeUpgradePhase,
  transfer?: NodeUpgradeEntry['transfer']
): string | null {
  return phaseText(t, phase, transfer, ({ transferredBytes, totalBytes }) =>
    formatBytesPair(transferredBytes, totalBytes)
  );
}

/** 同一句文案的短写法：进度写百分比。 */
export function upgradePhaseShortText(
  t: Translate,
  phase: NodeUpgradePhase,
  transfer?: NodeUpgradeEntry['transfer']
): string | null {
  return phaseText(
    t,
    phase,
    transfer,
    ({ transferredBytes, totalBytes }) =>
      `${Math.min(100, Math.floor((transferredBytes / totalBytes) * 100))}%`
  );
}

/** 只有阶段、不带进度数字的写法，供读屏播报。 */
export function upgradePhaseLabel(
  t: Translate,
  phase: NodeUpgradePhase,
  transfer?: NodeUpgradeEntry['transfer']
): string | null {
  return phaseText(t, phase, transfer, null);
}

function phaseText(
  t: Translate,
  phase: NodeUpgradePhase,
  transfer: NodeUpgradeEntry['transfer'],
  describe: DescribeTransfer | null
): string | null {
  if (phase === 'downloading') return downloadingText(t, transfer, describe);
  if (phase === 'executing') return t('nodes.upgrade.stateExecuting');
  if (phase === 'restarting' || phase === 'pending') return t('nodes.upgrade.stateRestarting');
  return null;
}

/** 入口正在搬字节时摆出数量，比一个不动的「下载中」有信息量；总量未知就只摆已传量。 */
function downloadingText(
  t: Translate,
  transfer: NodeUpgradeEntry['transfer'],
  describe: DescribeTransfer | null
): string {
  if (transfer?.kind === 'push') {
    return t('nodes.upgrade.statePushing', { progress: describe?.(transfer) ?? '' }).trim();
  }
  if (!transfer || !describe) return t('nodes.upgrade.stateDownloading');
  if (transfer.totalBytes > 0) {
    return t('nodes.upgrade.stateDownloadingBytes', { progress: describe(transfer) });
  }
  return t('nodes.upgrade.stateDownloadingSize', {
    size: formatBytesFixed(transfer.transferredBytes),
  });
}
