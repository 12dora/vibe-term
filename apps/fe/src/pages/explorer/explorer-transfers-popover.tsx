// 页头的「传输」按钮：角标是在跑的节点间任务数，点开是与设备页传输弹窗同一份任务列表。
// 按钮在文件管理器页面上常驻，所以任务同步与复制收尾的 watcher 也挂在这里。

import {
  type TransferJobView,
  isTerminalTransferState,
  useTransferJobs,
} from '@vibeterm/panels/files/transfers';
import type { ExplorerTab } from '@vibeterm/stores';
import { useExplorerStore } from '@vibeterm/stores/explorer';

import { Button } from '@vibeterm/ui/button';
import { IconTooltip } from '@vibeterm/ui/icon-tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@vibeterm/ui/popover';
import { ArrowLeftRight } from 'lucide-react';
import { type ReactElement, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import type { DialogNodeOption } from '../devices/dialog-nodes';
import { TransferJobsList } from '../devices/transfer/transfer-list';
import { useTransferJobsSync } from '../devices/transfer/use-transfer-jobs-sync';
import { useExplorerNodes } from './explorer-nodes';
import {
  pendingExplorerTransferNodeKey,
  subscribeExplorerTransfers,
  useExplorerTransferWatch,
} from './use-explorer-transfer-watch';

/** 角标只数节点间任务：浏览器上传 / 下载自己有进度 Toast。 */
export function runningNodeJobCount(jobs: readonly TransferJobView[]): number {
  return jobs.filter((job) => job.kind === 'node' && !isTerminalTransferState(job.state)).length;
}

/** 打开着标签页的节点（去重、排序后拼成稳定的串，可直接当 zustand selector 的返回值）。 */
export function tabNodeKey(tabs: Record<string, ExplorerTab>): string {
  return [...new Set(Object.values(tabs).map((tab) => tab.nodeId))].sort().join(',');
}

export interface TransferSyncInput {
  /** `tabNodeKey` 的结果。 */
  tabNodeKey: string;
  jobs: readonly TransferJobView[];
  /** `pendingExplorerTransferNodeKey()` 的结果。 */
  pendingNodeKey: string;
  find: (nodeId: string) => DialogNodeOption | undefined;
}

/**
 * 要拉任务列表并续订进度的节点：开着标签页的 ∪ store 里未结束任务所在的源节点 ∪ 登记表里
 * 等着收尾的任务所在的源节点。后两项保证「源节点的标签页已经关了、离开页面又回来」时任务
 * 仍能续上（否则角标卡住、没有完成提示、登记项也不会被摘掉）。
 * 只向在线且已登录的节点要，其余的请求注定失败。
 */
export function transferSyncNodeIds(input: TransferSyncInput): string[] {
  const ids = new Set<string>([...input.tabNodeKey.split(','), ...input.pendingNodeKey.split(',')]);
  for (const job of input.jobs) {
    if (job.kind === 'node' && !isTerminalTransferState(job.state)) ids.add(job.nodeId);
  }
  return [...ids].filter((id) => id !== '' && input.find(id)?.usable === true).sort();
}

export function ExplorerTransfersPanel({
  jobCount,
  options,
}: {
  jobCount: number;
  options: DialogNodeOption[];
}) {
  const { t } = useTranslation();
  if (jobCount === 0) {
    return (
      <p
        className="py-6 text-center text-xs text-muted-foreground"
        data-testid="explorer-transfers-empty"
      >
        {t('explorer.transfer.empty')}
      </p>
    );
  }
  return <TransferJobsList options={options} />;
}

function RunningBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span
      data-testid="explorer-transfers-count"
      className="vibeterm-scale-in pointer-events-none absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] leading-none font-medium text-primary-foreground tabular-nums"
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function ExplorerTransfersButton(): ReactElement {
  const { t } = useTranslation();
  const { options, find } = useExplorerNodes();
  const jobs = useTransferJobs();
  const nodeKey = useExplorerStore((state) => tabNodeKey(state.tabs));

  const pendingNodeKey = useSyncExternalStore(
    subscribeExplorerTransfers,
    pendingExplorerTransferNodeKey,
    pendingExplorerTransferNodeKey
  );
  const nodeIds = useMemo(
    () => transferSyncNodeIds({ tabNodeKey: nodeKey, jobs, pendingNodeKey, find }),
    [nodeKey, jobs, pendingNodeKey, find]
  );
  useTransferJobsSync(true, nodeIds);
  useExplorerTransferWatch();

  const label = t('explorer.toolbar.transfers');

  return (
    <div className="relative inline-flex">
      <Popover>
        <IconTooltip label={label}>
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                data-testid="explorer-transfers-button"
              />
            }
          >
            <ArrowLeftRight className="h-4 w-4" />
          </PopoverTrigger>
        </IconTooltip>
        <PopoverContent
          align="end"
          // 焦点留在触发按钮上：再按一次 Enter 是收起，而不是「清除已完成」
          initialFocus={false}
          aria-label={label}
          data-testid="explorer-transfers-popover"
          className="max-h-[min(60vh,calc(var(--available-height)-var(--vibeterm-safe-area-bottom)))] w-88 overscroll-contain rounded-xl"
        >
          <ExplorerTransfersPanel jobCount={jobs.length} options={options} />
        </PopoverContent>
      </Popover>
      <RunningBadge count={runningNodeJobCount(jobs)} />
    </div>
  );
}
