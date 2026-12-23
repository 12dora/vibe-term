// 节点表的多选与卡头「更多」：批量暂停 / 恢复 / 内存限额 / 升级 / 移除 / 卸载。
//
// 菜单项的可点性各自成一份纯函数（`bulkMenuStates`），单测直接对它断言；
// Base UI 的菜单走 portal，静态渲染什么都不输出，因此下拉内容也单独导出成不带 hook 的组件。

import type { NodeRow } from '@/node/mesh-nodes';
import type { NodeUpgradeController } from '@/node/upgrade/types';
import { isBatchEligible } from '@/node/upgrade/upgrade-batch';
import { Button } from '@vibeterm/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@vibeterm/ui/dropdown-menu';
import {
  CircleArrowUp,
  Ellipsis,
  MemoryStick,
  Pause,
  Play,
  ShieldAlert,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import { toast } from 'sonner';
import { loginCodeEligibleRows } from './login-code-eligibility';
import { requestLoginCode } from './login-code-request';
import type { Translate } from './node-detail-types';
import { planMemoryLimits } from './node-memory-limits';
import { eligiblePauseRows, eligibleResumeRows } from './pause-eligibility';
import { usePauseInflightGeneration } from './pause-inflight';
import type { NodeUninstallController } from './types';
import type { MemoryLimitsBatchController } from './use-memory-limits-batch';
import { defaultPauseIo, runPauseBatch } from './use-node-pause';
import { isUninstalling } from './use-node-uninstall';

/** 可勾选的行：入口自身不能选（它自己既不能被移除也不能被卸载），正在卸载的行也锁住。 */
export function selectableRows(rows: NodeRow[], scheduledIds: ReadonlySet<string>): NodeRow[] {
  // 待批准行还不是成员：升级 / 移除 / 卸载都打不到它，勾选只会让批量动作凭空多出失败项。
  return rows.filter(
    (row) => !row.isSelf && row.pending !== true && !isUninstalling(row, scheduledIds)
  );
}

export function toggleSelection(ids: ReadonlySet<string>, nodeId: string): ReadonlySet<string> {
  const next = new Set(ids);
  if (!next.delete(nodeId)) next.add(nodeId);
  return next;
}

/** 全选 / 全不选合成一个动作：没全选就全选，已全选就清空。 */
export function toggleAllSelection(
  ids: ReadonlySet<string>,
  selectable: NodeRow[]
): ReadonlySet<string> {
  const all = selectable.every((row) => ids.has(row.id));
  return all ? new Set<string>() : new Set(selectable.map((row) => row.id));
}

/** 摘掉已经不可选的 id；没有变化时返回原引用，避免白白重渲染。 */
export function pruneSelection(
  ids: ReadonlySet<string>,
  selectable: NodeRow[]
): ReadonlySet<string> {
  const alive = new Set(selectable.map((row) => row.id));
  const next = new Set([...ids].filter((id) => alive.has(id)));
  return next.size === ids.size ? ids : next;
}

// ---------------------------------------------------------------------------
// 卡头「更多」
// ---------------------------------------------------------------------------

export interface BulkItemState {
  disabled: boolean;
  /** 禁用原因；可点时为 `undefined`。 */
  title?: string;
}

export interface BulkMenuInput {
  selectedCount: number;
  /** 这次批量真能升级的台数（含被追加进来的本机）。 */
  eligibleUpgradeCount: number;
  /** 本机会跟着这一批一起升级：升到最后一步时当前页面会断一下。 */
  selfIncluded: boolean;
  latestKnown: boolean;
  /** 已有升级在跑（行内或批量）。 */
  upgradeBusy: boolean;
  /** 刷新后正在回读各节点升级状态。 */
  restoring: boolean;
  /** 上联当前接受管理写入。 */
  writable: boolean;
  blockedHint: string;
  uninstallRunning: boolean;
  revoking: boolean;
  /** 选中行里可以暂停 / 恢复的台数（暂停排除本机、当前转发节点；恢复排除本机与待批准；在途节点两边都不算）。 */
  eligiblePauseCount: number;
  eligibleResumeCount: number;
  /** 批量暂停 / 恢复正在跑。 */
  pauseBusy: boolean;
  /** 选中行里能改内存限额的台数（剔掉离线 / 未登录 / 已暂停 / 版本低于 2.7.0 的）。 */
  eligibleMemoryCount: number;
  /** 批量内存限额正在写入。 */
  memoryBusy: boolean;
  /** 选中行里能生成登录命令的台数（离线 / 版本过低的除外）。 */
  eligibleLoginCodeCount: number;
}

type BulkAction = 'pause' | 'resume' | 'memory' | 'loginCode' | 'upgrade' | 'revoke' | 'uninstall';

export type BulkMenuStates = Record<BulkAction, BulkItemState>;

/** 有别的批量在跑时给哪一句：按「谁在跑」取最贴切的那条。 */
function bulkBusyHint(input: BulkMenuInput, t: Translate): string {
  if (input.uninstallRunning) return t('nodes.uninstall.running');
  if (input.revoking) return t('nodes.selection.busy');
  if (input.pauseBusy) return t('nodes.pause.busy');
  if (input.memoryBusy) return t('nodes.memory.busy');
  if (input.restoring) return t('nodes.upgrade.restoring');
  return t('nodes.upgrade.allBusy');
}

function noneEligible(count: number, key: string, t: Translate): BulkItemState | undefined {
  return count === 0 ? { disabled: true, title: t(key) } : undefined;
}

function upgradeOwnState(input: BulkMenuInput, t: Translate): BulkItemState | undefined {
  if (!input.latestKnown) return { disabled: true, title: t('nodes.upgrade.releaseUnavailable') };
  if (input.eligibleUpgradeCount === 0)
    return { disabled: true, title: t('nodes.upgrade.allNone') };
  // 本机跟着这一批一起升：可点，但把「页面会断一下」提前说清楚。
  if (input.selfIncluded) return { disabled: false, title: t('nodes.selection.upgradeSelfNotice') };
  return undefined;
}

interface BulkRule {
  /** 这个动作要求上联收得下写入，且这一关排在「有别的批量在跑」前面。 */
  needsWritable?: boolean;
  /** 只读动作：不受别的批量在跑影响。 */
  ignoresBusy?: boolean;
  /** 动作自己的那一关；返回 undefined 表示可点。 */
  own?: (input: BulkMenuInput, t: Translate) => BulkItemState | undefined;
}

// 移除 / 卸载都以一次签名 `revoke-node` 收尾：上联不收写入时机器会被删干净，证书却撤不掉。
const BULK_RULES: Record<BulkAction, BulkRule> = {
  pause: {
    own: (input, t) => noneEligible(input.eligiblePauseCount, 'nodes.selection.pauseNone', t),
  },
  resume: {
    own: (input, t) => noneEligible(input.eligibleResumeCount, 'nodes.selection.resumeNone', t),
  },
  memory: {
    own: (input, t) => noneEligible(input.eligibleMemoryCount, 'nodes.memory.selectionNone', t),
  },
  loginCode: {
    ignoresBusy: true,
    own: (input, t) =>
      noneEligible(input.eligibleLoginCodeCount, 'nodes.loginCode.selectionNone', t),
  },
  upgrade: { own: upgradeOwnState },
  revoke: { needsWritable: true },
  uninstall: { needsWritable: true },
};

/**
 * 菜单项的可点性与禁用原因。共同的前置条件是「选中了东西」与「没有别的批量在跑」，
 * 各自再叠 `BULK_RULES` 里自己的那一关。
 */
export function bulkMenuStates(input: BulkMenuInput, t: Translate): BulkMenuStates {
  const busy: BulkItemState = { disabled: true, title: bulkBusyHint(input, t) };
  const anyBusy =
    input.upgradeBusy ||
    input.restoring ||
    input.uninstallRunning ||
    input.revoking ||
    input.pauseBusy ||
    input.memoryBusy;
  const state = (action: BulkAction): BulkItemState => {
    const rule = BULK_RULES[action];
    if (input.selectedCount === 0) return { disabled: true, title: t('nodes.selection.none') };
    if (rule.needsWritable && !input.writable) return { disabled: true, title: input.blockedHint };
    if (anyBusy && !rule.ignoresBusy) return busy;
    return rule.own?.(input, t) ?? { disabled: false };
  };
  return {
    pause: state('pause'),
    resume: state('resume'),
    memory: state('memory'),
    loginCode: state('loginCode'),
    upgrade: state('upgrade'),
    revoke: state('revoke'),
    uninstall: state('uninstall'),
  };
}

export interface BulkActionsMenuListProps {
  states: BulkMenuStates;
  labels: {
    pause: string;
    resume: string;
    memory: string;
    loginCode: string;
    upgrade: string;
    revoke: string;
    uninstall: string;
  };
  onPause: () => void;
  onResume: () => void;
  onMemory: () => void;
  onLoginCode: () => void;
  onUpgrade: () => void;
  onRevoke: () => void;
  onUninstall: () => void;
}

/**
 * 下拉内容。单独导出且不自带 hook：Base UI 的菜单走 portal，静态渲染什么都不输出，
 * 单测只能直接对元素树做断言（与 `AddDeviceMenuList` 同一套做法）。
 */
export function BulkActionsMenuList({
  states,
  labels,
  onPause,
  onResume,
  onMemory,
  onLoginCode,
  onUpgrade,
  onRevoke,
  onUninstall,
}: BulkActionsMenuListProps) {
  return (
    <>
      <DropdownMenuItem
        disabled={states.pause.disabled}
        title={states.pause.title}
        onClick={onPause}
        data-testid="nodes-bulk-pause"
      >
        <Pause className="size-4" />
        {labels.pause}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={states.resume.disabled}
        title={states.resume.title}
        onClick={onResume}
        data-testid="nodes-bulk-resume"
      >
        <Play className="size-4" />
        {labels.resume}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={states.memory.disabled}
        title={states.memory.title}
        onClick={onMemory}
        data-testid="nodes-bulk-memory"
      >
        <MemoryStick className="size-4" />
        {labels.memory}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={states.loginCode.disabled}
        title={states.loginCode.title}
        onClick={onLoginCode}
        data-testid="nodes-bulk-login-code"
      >
        <SquareTerminal className="size-4" />
        {labels.loginCode}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={states.upgrade.disabled}
        title={states.upgrade.title}
        onClick={onUpgrade}
        data-testid="nodes-bulk-upgrade"
      >
        <CircleArrowUp className="size-4" />
        {labels.upgrade}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={states.revoke.disabled}
        title={states.revoke.title}
        onClick={onRevoke}
        data-testid="nodes-bulk-revoke"
      >
        <ShieldAlert className="size-4" />
        {labels.revoke}
      </DropdownMenuItem>
      <DropdownMenuItem
        variant="destructive"
        disabled={states.uninstall.disabled}
        title={states.uninstall.title}
        onClick={onUninstall}
        data-testid="nodes-bulk-uninstall"
      >
        <Trash2 className="size-4" />
        {labels.uninstall}
      </DropdownMenuItem>
    </>
  );
}

/**
 * 批量升级的实际目标：勾选的行**再加上本机**。本机那一行不可勾选（移除 / 卸载都轮不到它），
 * 但升级必须带得上它——持久化的「普通节点 → 本机」次序与入口重启后的续跑，只有本机
 * 真的进了批量才走得到。一个都没勾时不追加：菜单仍然停在「须先勾选节点」。
 */
export function bulkUpgradeTargets(
  selected: NodeRow[],
  selfRow: NodeRow | null,
  latestVersion: string | null
): { rows: NodeRow[]; selfIncluded: boolean } {
  if (selected.length === 0 || !selfRow) return { rows: selected, selfIncluded: false };
  // 用批量自己的那把尺子（`upgradeBlockReason` 为空 + 版本可解析且低于 latest）：
  // 换一把更松的只会让标签写着「含本机」而 `launchUpgradeBatch` 转头把它筛掉。
  if (!isBatchEligible(selfRow, latestVersion)) return { rows: selected, selfIncluded: false };
  return { rows: [...selected, selfRow], selfIncluded: true };
}

async function executePauseBatch(
  rows: NodeRow[],
  action: 'pause' | 'resume',
  pauseBusy: boolean,
  setPauseBusy: (busy: boolean) => void,
  onChanged: () => void,
  t: (key: string, options?: Record<string, unknown>) => string
): Promise<void> {
  if (rows.length === 0 || pauseBusy) return;
  setPauseBusy(true);
  try {
    const { failed } = await runPauseBatch(rows, action, defaultPauseIo, onChanged);
    if (failed > 0) toast.error(t('nodes.pause.batchFailed', { count: failed }));
  } finally {
    setPauseBusy(false);
  }
}

export interface BulkActionsMenuProps {
  rows: NodeRow[];
  selfRow: NodeRow | null;
  upgrade: NodeUpgradeController;
  uninstall: NodeUninstallController;
  memory: MemoryLimitsBatchController;
  revoking: boolean;
  onRevoke: () => void;
  onChanged: () => void;
  writable: boolean;
  blockedHint: string;
}

interface BulkMenuPlan {
  states: BulkMenuStates;
  /** 升级的实际目标（可能被追加了本机）。 */
  upgradeRows: NodeRow[];
  upgradeCount: number;
  selfIncluded: boolean;
  pauseTargets: NodeRow[];
  resumeTargets: NodeRow[];
}

/** 把控制器状态与各动作的资格过滤收成菜单要的那一份输入。 */
function useBulkMenuPlan(props: BulkActionsMenuProps, pauseBusy: boolean): BulkMenuPlan {
  const { t } = useTranslation();
  const pathname = useLocation().pathname;
  const { rows, upgrade, uninstall, memory } = props;
  const latestVersion = upgrade.latest?.latestVersion ?? null;
  const targets = bulkUpgradeTargets(rows, props.selfRow, latestVersion);
  const upgradeCount = upgrade.eligibleCount(targets.rows);
  const pauseTargets = eligiblePauseRows(rows, pathname);
  const resumeTargets = eligibleResumeRows(rows, pathname);
  const states = bulkMenuStates(
    {
      selectedCount: rows.length,
      eligibleUpgradeCount: upgradeCount,
      selfIncluded: targets.selfIncluded,
      latestKnown: Boolean(latestVersion),
      upgradeBusy: upgrade.anyRunning || upgrade.batch.running,
      restoring: upgrade.restoring,
      writable: props.writable,
      blockedHint: props.blockedHint,
      uninstallRunning: uninstall.running,
      revoking: props.revoking,
      eligiblePauseCount: pauseTargets.length,
      eligibleResumeCount: resumeTargets.length,
      pauseBusy,
      eligibleMemoryCount: planMemoryLimits(rows).targets.length,
      memoryBusy: memory.running,
      eligibleLoginCodeCount: loginCodeEligibleRows(rows).length,
    },
    t
  );
  return {
    states,
    upgradeRows: targets.rows,
    upgradeCount,
    selfIncluded: targets.selfIncluded,
    pauseTargets,
    resumeTargets,
  };
}

/**
 * 「更多」：对**选中的行**批量暂停 / 恢复 / 改内存限额 / 生成登录命令 / 升级 / 移除 / 卸载。没有单独的「全部升级」了——
 * 全选再走这个菜单即可，两个入口做同一件事只会让人猜它们有什么区别。
 * 升级是唯一会自动带上本机的动作，标签里写明「含本机」。
 */
export function BulkActionsMenu(props: BulkActionsMenuProps) {
  const { t } = useTranslation();
  const { rows, upgrade, uninstall, memory, onRevoke, onChanged } = props;
  usePauseInflightGeneration();
  const [pauseBusy, setPauseBusy] = useState(false);
  const plan = useBulkMenuPlan(props, pauseBusy);

  const runBatch = (action: 'pause' | 'resume', batchRows: NodeRow[]) => {
    void executePauseBatch(batchRows, action, pauseBusy, setPauseBusy, onChanged, t);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('nodes.selection.more')}
            title={t('nodes.selection.more')}
            data-testid="nodes-bulk-menu"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <BulkActionsMenuList
          states={plan.states}
          labels={{
            pause: t('nodes.selection.pause'),
            resume: t('nodes.selection.resume'),
            memory: t('nodes.selection.memory'),
            loginCode: t('nodes.loginCode.title'),
            upgrade: t(
              plan.selfIncluded ? 'nodes.selection.upgradeWithSelf' : 'nodes.selection.upgrade',
              { count: plan.upgradeCount }
            ),
            revoke: t('nodes.selection.revoke'),
            uninstall: t('nodes.selection.uninstall'),
          }}
          onPause={() => void runBatch('pause', plan.pauseTargets)}
          onResume={() => void runBatch('resume', plan.resumeTargets)}
          onMemory={() => memory.request(rows)}
          onLoginCode={() => requestLoginCode(rows.map((row) => row.id))}
          onUpgrade={() => upgrade.startAll(plan.upgradeRows)}
          onRevoke={onRevoke}
          onUninstall={() => uninstall.request(rows)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
