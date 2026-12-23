// 设备页的概览（默认模式）：工具栏、最外层的机器，再逐个分组；没有任何拖拽。
// 每一节里先是在线机器的卡片网格，离线机器收在节末，每台一行。

import { ONLINE_FILTERS, type OnlineFilter } from '@/lib/online-filter';
import {
  ROOT_CONTAINER_ID,
  folderContainerId,
  listContainers,
  parseNodeElementId,
} from '@vibeterm/panels/device-folders';
import type { DeviceFolder, DeviceFolderLayout } from '@vibeterm/shared';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@vibeterm/ui/collapsible';
import { Input } from '@vibeterm/ui/input';
import { SegmentedControl } from '@vibeterm/ui/segmented-control';
import { ChevronRight } from 'lucide-react';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { NODE_GRID_CLASS, NodeCard, type NodeCardProps, OfflineNodeRow } from './node-card';
import { type NodeDeviceGroupEntry, markRestarting } from './node-group-state';
import { UpgradeAllButton } from './node-upgrade-controls';
import { useRunningUpgradeIds } from './node-upgrade-store';
import {
  createOverviewIndex,
  isOfflineNode,
  matchesOverview,
  overviewCounts,
} from './overview-index';

/** 机器不多时一眼看得完，不摆搜索与筛选 */
const FILTER_MIN_NODES = 4;

interface FilterState {
  query: string;
  filter: OnlineFilter;
}

const NO_FILTER: FilterState = { query: '', filter: 'all' };

function OverviewToolbar({
  counts,
  value,
  onChange,
}: {
  counts: ReturnType<typeof overviewCounts>;
  /** null = 机器太少，只留计数 */
  value: FilterState | null;
  onChange: (next: FilterState) => void;
}) {
  const { t } = useTranslation();
  return (
    <div data-testid="devices-toolbar" className="flex flex-wrap items-center gap-2">
      <p data-testid="devices-summary" className="flex-1 text-sm text-muted-foreground">
        {t('devices.overview.summary', counts)}
      </p>
      <UpgradeAllButton />
      {value && (
        <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
          <Input
            type="search"
            size="sm"
            value={value.query}
            data-testid="devices-search"
            aria-label={t('devices.overview.search')}
            placeholder={t('devices.overview.search')}
            className="min-w-0 flex-1 sm:w-48"
            onChange={(event) => onChange({ ...value, query: event.target.value })}
          />
          <SegmentedControl<OnlineFilter>
            size="sm"
            value={value.filter}
            aria-label={t('devices.overview.filterLabel')}
            onValueChange={(filter) => onChange({ ...value, filter })}
            items={ONLINE_FILTERS.map((filter) => ({
              value: filter,
              label: t(`devices.overview.filter.${filter}`),
              testId: `devices-filter-${filter}`,
            }))}
          />
        </div>
      )}
    </div>
  );
}

type NodesProps = Pick<NodeCardProps, 'mesh' | 'onReport'> & {
  nodes: readonly NodeDeviceGroupEntry[];
  visible: ReadonlySet<string>;
};

function NodeSection({ nodes, visible, mesh, onReport }: NodesProps) {
  const cards = nodes.filter((node) => !isOfflineNode(node));
  const offline = nodes.filter(isOfflineNode);
  const shows = (node: NodeDeviceGroupEntry) => visible.has(node.runtimeNodeId);
  const props = (node: NodeDeviceGroupEntry) => ({
    node,
    mesh,
    onReport,
    hidden: !shows(node),
  });
  const cardsShown = cards.some(shows);
  return (
    <>
      <div hidden={!cardsShown} data-testid="devices-node-list" className={NODE_GRID_CLASS}>
        {cards.map((node) => (
          <NodeCard key={node.runtimeNodeId} {...props(node)} />
        ))}
      </div>
      <div
        hidden={!offline.some(shows)}
        data-testid="devices-offline-list"
        className={cn(
          'grid min-w-0 gap-x-7 sm:grid-cols-2 lg:grid-cols-3',
          cardsShown && 'mt-2.5 border-t border-border/60 pt-1.5'
        )}
      >
        {offline.map((node) => (
          <OfflineNodeRow key={node.runtimeNodeId} {...props(node)} />
        ))}
      </div>
    </>
  );
}

function FolderOverview({
  folder,
  open,
  onOpenChange,
  ...section
}: NodesProps & {
  folder: DeviceFolder;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      render={<section />}
      data-testid={`device-folder-${folder.id}`}
      className="min-w-0"
    >
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid={`device-folder-toggle-${folder.id}`}
            className="mb-1.5 max-w-full aria-expanded:bg-transparent aria-expanded:hover:bg-muted"
          />
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            'text-muted-foreground transition-transform duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none',
            open && 'rotate-90'
          )}
        />
        <span className="truncate">{folder.name}</span>
        <span className="font-normal tabular-nums text-muted-foreground">
          {section.nodes.length}
        </span>
      </CollapsibleTrigger>
      {/* 收起也不卸载：窗口计数与搜索要包含它们 */}
      <CollapsibleContent keepMounted>
        <NodeSection {...section} />
      </CollapsibleContent>
    </Collapsible>
  );
}

export interface DevicesOverviewProps {
  groups: NodeDeviceGroupEntry[];
  mesh: boolean;
  layout: DeviceFolderLayout;
  /** 没有放进布局的节点，按默认顺序排在最外层末尾 */
  rootNodeIds: readonly string[];
  /** 分组展开态，与整理模式共用；缺键视为展开 */
  expanded: Record<string, boolean>;
  onExpandedChange: (folderId: string, expanded: boolean) => void;
}

/** 容器 id → 其中的机器；布局里已不在 mesh 列表的节点略过。 */
function nodesByContainer(
  groups: readonly NodeDeviceGroupEntry[],
  layout: DeviceFolderLayout,
  rootNodeIds: readonly string[]
): Map<string, NodeDeviceGroupEntry[]> {
  const byId = new Map(groups.map((group) => [group.runtimeNodeId, group]));
  const result = new Map<string, NodeDeviceGroupEntry[]>();
  for (const [containerId, container] of listContainers(layout, rootNodeIds)) {
    const nodes = container.nodeIds.flatMap(
      (elementId) => byId.get(parseNodeElementId(elementId) ?? '') ?? []
    );
    result.set(containerId, nodes);
  }
  return result;
}

export function DevicesOverview({
  groups: listed,
  mesh,
  layout,
  rootNodeIds,
  expanded,
  onExpandedChange,
}: DevicesOverviewProps) {
  const { t } = useTranslation();
  const upgradingIds = useRunningUpgradeIds();
  const groups = useMemo(() => markRestarting(listed, upgradingIds), [listed, upgradingIds]);
  const [index] = useState(createOverviewIndex);
  const snapshot = useSyncExternalStore(index.subscribe, index.getSnapshot, index.getSnapshot);
  const [filterState, setFilterState] = useState(NO_FILTER);

  const filterable = mesh && groups.length >= FILTER_MIN_NODES;
  const active = filterable ? filterState : NO_FILTER;
  const filtering = active.filter !== 'all' || active.query.trim() !== '';
  const visible = useMemo(
    () =>
      new Set(
        groups
          .filter((node) => matchesOverview(node, snapshot, active))
          .map((node) => node.runtimeNodeId)
      ),
    [groups, snapshot, active]
  );
  const containers = useMemo(
    () => nodesByContainer(groups, layout, rootNodeIds),
    [groups, layout, rootNodeIds]
  );
  const folders = useMemo(
    () => [...layout.folders].sort((a, b) => a.sortOrder - b.sortOrder),
    [layout.folders]
  );
  const section = { visible, mesh, onReport: index.report };

  return (
    <div data-testid="devices-page" className="flex min-w-0 flex-col gap-3">
      {mesh && (
        <OverviewToolbar
          counts={overviewCounts(groups, snapshot)}
          value={filterable ? filterState : null}
          onChange={setFilterState}
        />
      )}
      <div className="min-w-0">
        <NodeSection nodes={containers.get(ROOT_CONTAINER_ID) ?? []} {...section} />
      </div>
      {folders.map((folder) => {
        const nodes = containers.get(folderContainerId(folder.id)) ?? [];
        // 筛选时没有命中的分组只藏不卸，理由同 `NodeCard` 的 hidden
        const hidden = filtering && !nodes.some((node) => visible.has(node.runtimeNodeId));
        return (
          <div key={folder.id} hidden={hidden} className="min-w-0">
            <FolderOverview
              folder={folder}
              nodes={nodes}
              open={filtering || expanded[folder.id] !== false}
              onOpenChange={(open) => onExpandedChange(folder.id, open)}
              {...section}
            />
          </div>
        );
      })}
      {filtering && visible.size === 0 && (
        <p
          data-testid="devices-no-match"
          className="py-8 text-center text-sm text-muted-foreground"
        >
          {t('devices.overview.noMatch')}
        </p>
      )}
    </div>
  );
}
