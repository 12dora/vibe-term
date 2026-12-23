// 设备页的主体：默认的概览（`devices-overview`）与整理模式的分组列表，两者读同一份分组布局。
//
// 分组列表本身（拖拽、折叠、菜单、落点判定）在 `@vibeterm/panels/device-folders`，与业务解耦；
// 这里只负责把节点 id 翻译成全宽「node 分节」（把手塞进分组头），把布局变更交给
// `use-device-folders`（只打 self 节点），并把顶栏用的命令登记出去。

import {
  type DeviceFolderDrop,
  type DeviceFolderNodeContext,
  DeviceFolderTree,
  type DeviceFolderTreeHandle,
  applyDrop,
  implicitRootNodeIds,
} from '@vibeterm/panels/device-folders';
import { useUIStore } from '@vibeterm/stores/react';
import { Button } from '@vibeterm/ui/button';
import { Reveal } from '@vibeterm/ui/motion';
import { Notice } from '@vibeterm/ui/notice';
import { type Ref, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DevicesOverview } from './devices-overview';
import { NodeDeviceGroup } from './node-device-group';
import type { NodeDeviceGroupEntry } from './node-group-state';
import {
  registerDevicesPageCommands,
  setDevicesOrganizing,
  useDevicesOrganizing,
} from './page-commands';
import { type DeviceFoldersApi, useDeviceFolders } from './use-device-folders';

/** 节点分组 → 列表的候选节点 id（顺序即根层隐式节点的顺序：self 在前，其余按名） */
export function nodeCandidates(groups: readonly NodeDeviceGroupEntry[]): string[] {
  return groups.map((group) => group.runtimeNodeId);
}

export interface DeviceFoldersViewProps {
  groups: NodeDeviceGroupEntry[];
  /** false = standalone：只有本机一台，不要分组头、工具栏与链路文案 */
  mesh: boolean;
}

function FoldersLoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Notice
      tone="error"
      testId="devices-folders-error"
      action={
        <Button type="button" size="xs" variant="outline" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      }
    >
      {t('devices.folders.loadFailed')}
    </Notice>
  );
}

interface OrganizeTreeProps extends DeviceFoldersViewProps {
  folders: DeviceFoldersApi;
  /** 没有 placement 的节点，按默认顺序排在根层末尾 */
  implicit: readonly string[];
  expanded: Record<string, boolean>;
  onExpandedChange: (folderId: string, expanded: boolean) => void;
  ref: Ref<DeviceFolderTreeHandle>;
}

function OrganizeTree({
  folders,
  groups,
  mesh,
  implicit,
  expanded,
  onExpandedChange,
  ref,
}: OrganizeTreeProps) {
  const { layout, submitLayout } = folders;
  const groupsById = useMemo(
    () => new Map(groups.map((group) => [group.runtimeNodeId, group])),
    [groups]
  );
  const renderNode = useCallback(
    (nodeId: string, ctx: DeviceFolderNodeContext) => {
      const group = groupsById.get(nodeId);
      // mesh 列表里已经没有这台机器（被移除 / 撤销）：不渲染，也不动布局
      if (!group) return null;
      return <NodeDeviceGroup node={group} showHeader={mesh} dragControls={ctx.dragControls} />;
    },
    [groupsById, mesh]
  );

  const nodeLabel = useCallback(
    (nodeId: string) => groupsById.get(nodeId)?.name ?? nodeId,
    [groupsById]
  );

  // standalone 只有一个节点且没有分组头：根层的它拖不到别处去；进了分组的仍要能拖回来
  const nodeDraggable = useCallback(
    (_nodeId: string, ctx: { folderId: string | null }) => mesh || ctx.folderId !== null,
    [mesh]
  );

  const handleDrop = useCallback(
    (drop: DeviceFolderDrop) => submitLayout(applyDrop(layout, drop, implicit)),
    [layout, implicit, submitLayout]
  );

  return (
    <DeviceFolderTree
      ref={ref}
      layout={layout}
      implicitRootNodeIds={implicit}
      renderNode={renderNode}
      nodeLabel={nodeLabel}
      nodeDraggable={nodeDraggable}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      onDrop={handleDrop}
      onCreateFolder={folders.createFolder}
      onRenameFolder={folders.renameFolder}
      onDeleteFolder={folders.deleteFolder}
      // 布局提交在飞时禁用拖拽，避免先发后到的旧顺序覆盖新顺序（与设备排序同一条规则）
      disabled={folders.pending}
    />
  );
}

export function DeviceFoldersView({ groups, mesh }: DeviceFoldersViewProps) {
  const folders = useDeviceFolders();
  const organizing = useDevicesOrganizing();
  const expanded = useUIStore((state) => state.deviceFolderExpanded);
  const setExpanded = useUIStore((state) => state.setDeviceFolderExpanded);
  const treeRef = useRef<DeviceFolderTreeHandle>(null);
  const newFolderRequested = useRef(false);

  // 顶栏的按钮隔着一棵子树，只能靠模块级注册表把入口递上去
  const { resetLayout, layoutBusy } = folders;
  useEffect(
    () =>
      registerDevicesPageCommands({
        newFolder: () => {
          if (treeRef.current) treeRef.current.startNewFolder();
          else newFolderRequested.current = true;
          setDevicesOrganizing(true);
        },
        resetLayout,
        layoutBusy,
      }),
    [resetLayout, layoutBusy]
  );

  // 从概览点「新建分组」：先切到整理模式，等分组列表挂上再打开编辑行
  useEffect(() => {
    if (!organizing || !newFolderRequested.current) return;
    newFolderRequested.current = false;
    treeRef.current?.startNewFolder();
  }, [organizing]);

  const { layout, pending } = folders;
  const candidates = useMemo(() => nodeCandidates(groups), [groups]);
  const implicit = useMemo(() => implicitRootNodeIds(layout, candidates), [layout, candidates]);

  return (
    <Reveal data-testid="devices-folders-view" className="flex w-full min-w-0 flex-col gap-4">
      {folders.isError && <FoldersLoadError onRetry={folders.refetch} />}
      {organizing ? (
        <OrganizeTree
          ref={treeRef}
          folders={folders}
          groups={groups}
          mesh={mesh}
          implicit={implicit}
          expanded={expanded}
          onExpandedChange={setExpanded}
        />
      ) : (
        <DevicesOverview
          groups={groups}
          mesh={mesh}
          layout={layout}
          rootNodeIds={implicit}
          expanded={expanded}
          onExpandedChange={setExpanded}
        />
      )}
      {pending && <span data-testid="devices-folders-pending" className="sr-only" />}
    </Reveal>
  );
}
