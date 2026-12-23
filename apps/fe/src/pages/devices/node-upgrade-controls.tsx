// 设备页的升级控件：卡片标签、「更多」菜单项、工具栏的「全部升级」。各自只订阅自己那一份状态。

import type { MeshNodesState } from '@/node/mesh-nodes';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@vibeterm/ui/dropdown-menu';
import { InfoTip } from '@vibeterm/ui/popover';
import { CircleArrowUp, Loader2, MoreHorizontal, RotateCcw, Square } from 'lucide-react';
import { type ComponentType, use, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NodeUpgradeHostProps } from './node-upgrade-host';
import {
  NodeUpgradeContext,
  type NodeUpgradeStore,
  useNodeUpgradeSummary,
  useNodeUpgradeView,
} from './node-upgrade-store';

type EntryState = Pick<MeshNodesState, 'mode' | 'entryNodeId' | 'loadedAt'>;

/**
 * 入口身份与节点列表都由服务端给出之后才挂控制器：它会续跑上次的批量，不能照着本地缓存动手。
 * 按入口 id 重建，换了入口就从头来过。
 */
export function NodeUpgradeGate({ store, mesh }: { store: NodeUpgradeStore; mesh: EntryState }) {
  const { mode, entryNodeId, loadedAt } = mesh;
  if (mode?.mode !== 'mesh' || !entryNodeId || loadedAt === null) return null;
  return <NodeUpgradeLoader key={entryNodeId} store={store} />;
}

/** 控制器随页面之后加载；加载失败时页面照常可用，只是没有升级入口，下次进入再试。 */
function NodeUpgradeLoader({ store }: { store: NodeUpgradeStore }) {
  const [Host, setHost] = useState<ComponentType<NodeUpgradeHostProps> | null>(null);
  useEffect(() => {
    let active = true;
    import('./node-upgrade-host').then(
      (module) => active && setHost(() => module.NodeUpgradeHost),
      () => undefined
    );
    return () => {
      active = false;
    };
  }, []);
  return Host && <Host store={store} />;
}

/** 标题行内的标签高度，比行高矮一截 */
const TAG_CLASS = 'h-5 rounded-md px-1 text-[11px] font-normal';
const WIDE_TAG_CLASS = 'max-w-28 shrink-0 justify-start';

interface NodeUpgradeControlProps {
  nodeId: string;
  /** 每台机器都有同样的按钮：无障碍名称要写明是哪一台 */
  name: string;
}

export function NodeUpgradeTag({ nodeId, name }: NodeUpgradeControlProps) {
  const { t } = useTranslation();
  const store = use(NodeUpgradeContext);
  const view = useNodeUpgradeView(nodeId);
  if (!view) return null;
  if (view.kind === 'running') {
    return (
      <span
        data-wide-tag=""
        data-testid={`devices-node-upgrading-${nodeId}`}
        title={view.detail}
        className={cn(
          'inline-flex items-center bg-warning-soft tabular-nums text-warning',
          TAG_CLASS,
          WIDE_TAG_CLASS
        )}
      >
        <span className="truncate">{view.text}</span>
      </span>
    );
  }
  if (view.kind === 'failed') {
    return (
      <InfoTip content={view.error} contentTestId={`devices-node-upgrade-error-${nodeId}`}>
        <Button
          variant="destructive"
          size="xs"
          data-wide-tag=""
          data-testid={`devices-node-upgrade-failed-${nodeId}`}
          aria-label={`${name} ${t('nodes.upgrade.failedTag')}`}
          className={cn(TAG_CLASS, WIDE_TAG_CLASS)}
        >
          <span className="truncate">{t('nodes.upgrade.failedTag')}</span>
        </Button>
      </InfoTip>
    );
  }
  return (
    <Button
      variant="ghost"
      size="xs"
      disabled={view.disabled}
      title={view.hint}
      data-testid={`devices-node-outdated-${nodeId}`}
      aria-label={`${name} ${t('devices.overview.outdated')}`}
      className={cn(
        TAG_CLASS,
        'bg-warning-soft text-warning hover:bg-warning-soft hover:text-warning hover:underline dark:hover:bg-warning-soft'
      )}
      onClick={() => store.commands()?.start(nodeId)}
    >
      <CircleArrowUp aria-hidden="true" className="size-3.5 @2xs:hidden" />
      <span className="@max-2xs:sr-only">{t('devices.overview.outdated')}</span>
    </Button>
  );
}

/** 菜单里的升级 / 重试 / 停止；没有可做的事时不出现。 */
export function NodeUpgradeMenuItem({ nodeId }: { nodeId: string }) {
  const { t } = useTranslation();
  const store = use(NodeUpgradeContext);
  const view = useNodeUpgradeView(nodeId);
  if (!view) return null;
  if (view.kind === 'running') {
    const cancelling = view.cancel === 'cancelling';
    if (!view.cancel) return null;
    return (
      <DropdownMenuItem
        disabled={cancelling}
        data-testid={`devices-node-upgrade-cancel-${nodeId}`}
        onClick={() => store.commands()?.cancel(nodeId)}
      >
        {cancelling ? (
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
        ) : (
          <Square className="size-4" />
        )}
        {t(cancelling ? 'nodes.upgrade.cancelling' : 'nodes.upgrade.cancel')}
      </DropdownMenuItem>
    );
  }
  const failed = view.kind === 'failed';
  const Icon = failed ? RotateCcw : CircleArrowUp;
  return (
    <DropdownMenuItem
      disabled={failed ? !view.retryable : view.disabled}
      title={failed ? undefined : view.hint}
      data-testid={`devices-node-upgrade-${nodeId}`}
      onClick={() => store.commands()?.start(nodeId)}
    >
      <Icon className="size-4" />
      {t(failed ? 'nodes.upgrade.retry' : 'nodes.upgrade.action')}
    </DropdownMenuItem>
  );
}

/** 没有主设备的卡片没有「更多」菜单：有升级动作时补一个。 */
export function NodeUpgradeMenu({ nodeId, name }: NodeUpgradeControlProps) {
  const { t } = useTranslation();
  const view = useNodeUpgradeView(nodeId);
  if (!view || (view.kind === 'running' && !view.cancel)) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="-mx-1"
            data-testid={`devices-node-actions-${nodeId}`}
            aria-label={`${name} ${t('devices.menu.more')}`}
            title={t('devices.menu.more')}
          />
        }
      >
        <MoreHorizontal className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <NodeUpgradeMenuItem nodeId={nodeId} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function UpgradeAllButton() {
  const { t } = useTranslation();
  const store = use(NodeUpgradeContext);
  const { eligible, blockedHint, running, completed, total } = useNodeUpgradeSummary();
  if (!running && eligible === 0) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={blockedHint !== null || running}
      title={blockedHint ?? undefined}
      data-testid="devices-upgrade-all"
      className="tabular-nums"
      onClick={() => store.commands()?.startAll()}
    >
      {running ? (
        <Loader2 className="animate-spin motion-reduce:animate-none" />
      ) : (
        <CircleArrowUp />
      )}
      {t('nodes.upgrade.all')} {running ? `${completed}/${total}` : `(${eligible})`}
    </Button>
  );
}
