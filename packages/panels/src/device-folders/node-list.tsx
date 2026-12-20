// 一个容器（根层 / 某个分组）里的全宽节点列表：每个节点独占一整行，上下依次排布。
//
// 拖拽预览 = 松手之后的真实排布：DOM 顺序始终是数据顺序（被拖节点不重挂、焦点不丢），预览只改
// 条目的 CSS `order`——同容器重排把被拖节点（变暗的那个）挪到落点，跨容器在落点摆占位条，
// 兄弟由列表真实回流让位，位置变化由 `flip.ts` 补过渡。指针拖拽时 sortable 不加位移
// （`noDisplacement`）；键盘拖拽沿用 `verticalListSortingStrategy` 的位移预览、不改 `order`、
// 也不开回流过渡（见 `tree-context.ts` 的 `reflow`）。
// 列表高度在拖拽期间被冻结（`use-frozen-heights.ts`），不会从指针底下缩回去。

import { useDndContext, useDroppable } from '@dnd-kit/core';
import {
  SortableContext,
  type SortingStrategy,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DeviceFolderNodeShell } from './draggable-item';
import { useFlipReflow } from './flip';
import { FolderDropArea } from './folder-section';
import {
  type DeviceFolderContainer,
  PLACEHOLDER_ITEM_ID,
  bodyDropZoneId,
  containerFolderId,
  nodeElementId,
  parseNodeElementId,
  previewItemOrder,
} from './folder-tree-model';
import { useTree } from './tree-context';
import { FREEZE_HEIGHT_ATTR } from './use-frozen-heights';

/** 量不到被拖节点高度时占位条的兜底高度 */
const PLACEHOLDER_MIN_HEIGHT = 48;

/** 占位条的最小高度：被拖节点量到的高度，量不到（或太矮）时用兜底值 */
export function placeholderMinHeight(activeHeight: number | null | undefined): number {
  return Math.max(activeHeight ?? 0, PLACEHOLDER_MIN_HEIGHT);
}

/** 兄弟一律不加位移：让位靠真实的列表回流 */
const noDisplacement: SortingStrategy = () => null;

/**
 * 预览期间每个条目的 CSS `order`（下标即视觉位置）；视觉顺序与 DOM 顺序一致时返回 null
 * （不在预览 / 预览落回原位），条目上就不留 `order`。
 */
export function previewOrderMap(
  domOrder: readonly string[],
  visualOrder: readonly string[]
): Map<string, number> | null {
  const same =
    domOrder.length === visualOrder.length && domOrder.every((id, i) => id === visualOrder[i]);
  return same ? null : new Map(visualOrder.map((id, index) => [id, index]));
}

function NodeItem({
  nodeId,
  containerId,
  folderId,
  order,
}: {
  nodeId: string;
  containerId: string;
  folderId: string | null;
  order: number | undefined;
}) {
  const { renderNode, nodeDraggable, dragDisabled, showHandles, placedNodeIds } = useTree();
  const implicit = !placedNodeIds.has(nodeId);
  if (nodeDraggable && !nodeDraggable(nodeId, { folderId })) {
    const content = renderNode(nodeId, { folderId, implicit, dragDisabled, dragControls: null });
    if (content === null || content === undefined || content === false) return null;
    return (
      <div
        data-testid={`device-folder-item-node:${nodeId}`}
        data-flip-id={nodeElementId(nodeId)}
        className="w-full min-w-0"
        style={{ order }}
      >
        {content}
      </div>
    );
  }
  return (
    <DeviceFolderNodeShell
      nodeId={nodeId}
      containerId={containerId}
      disabled={dragDisabled}
      order={order}
    >
      {(dragControls) =>
        renderNode(nodeId, {
          folderId,
          implicit,
          dragDisabled,
          dragControls: showHandles ? dragControls : null,
        })
      }
    </DeviceFolderNodeShell>
  );
}

/**
 * 跨容器拖拽时插进目标容器的全宽占位条：高度不低于被拖节点量到的高度，把后面的兄弟顶开。
 * 它注册成 droppable 只是为了让 dnd-kit 量出它当前的矩形（碰撞判定的迟滞要知道「预览现在摆在哪」），
 * 不是落点，判定永远不会返回它；被拖的节点自始至终留在原容器里（只是变暗），免得它的 React 子树
 * （宿主的 runtime scope / QueryClientProvider / 面板）在拖拽途中重挂。
 */
function DropPlaceholder({ order }: { order: number }) {
  const { active, activeNodeRect } = useDndContext();
  const { setNodeRef } = useDroppable({ id: PLACEHOLDER_ITEM_ID });
  const nodeId = active ? parseNodeElementId(String(active.id)) : null;
  // 松手之后到布局落定之间占位条还在（见 `use-tree-drag.ts`），那时已经没有 active：
  // 沿用拖拽中最后一次的高度，不让它在最后几帧缩成兜底尺寸。
  const heightRef = useRef<number | null>(null);
  if (nodeId) {
    heightRef.current = placeholderMinHeight(activeNodeRect?.height);
  }
  return (
    <div
      ref={setNodeRef}
      aria-hidden="true"
      data-testid="device-folder-drop-placeholder"
      data-flip-id={PLACEHOLDER_ITEM_ID}
      className="w-full min-w-0 rounded-xl border-2 border-dashed border-ring/50 bg-accent/30"
      style={{ order, minHeight: heightRef.current ?? placeholderMinHeight(null) }}
    />
  );
}

export function NodeList({ containerId }: { containerId: string }) {
  const { t } = useTranslation();
  const tree = useTree();
  const container = tree.containers.get(containerId);
  const folderId = containerFolderId(containerId) ?? null;
  if (!container) return null;

  if (container.nodeIds.length === 0) {
    if (folderId === null) return null;
    return (
      <FolderDropArea
        zoneId={bodyDropZoneId(containerId)}
        testId={`device-folder-drop-${folderId}`}
        active={tree.dropContainerId === containerId}
        label={t('devices.folders.empty')}
        activeLabel={t('devices.folders.dropHere', {
          name: tree.foldersById.get(folderId)?.name ?? '',
        })}
      />
    );
  }

  return <NodeStack container={container} />;
}

function NodeStack({ container }: { container: DeviceFolderContainer }) {
  const tree = useTree();
  const { containerId, folderId, nodeIds } = container;
  const visual = previewItemOrder(containerId, nodeIds, tree.placeholder, tree.reorder);
  const orders = previewOrderMap(nodeIds, visual);
  const placeholderOrder = orders?.get(PLACEHOLDER_ITEM_ID);
  const listRef = useRef<HTMLDivElement>(null);
  // 键盘拖拽时兄弟带着 sortable 的内联位移，布局位置没变：不做回流过渡
  useFlipReflow(listRef, visual.join('|'), tree.flipTracking && tree.reflow);
  const freeze = { [FREEZE_HEIGHT_ATTR]: '' };

  return (
    <SortableContext
      items={nodeIds}
      strategy={tree.reflow ? noDisplacement : verticalListSortingStrategy}
      disabled={tree.dragDisabled}
    >
      <div
        ref={listRef}
        data-testid="devices-node-list"
        className="relative flex w-full min-w-0 flex-col gap-4"
        {...freeze}
      >
        {nodeIds.map((elementId) => {
          const nodeId = parseNodeElementId(elementId);
          if (!nodeId) return null;
          return (
            <NodeItem
              key={elementId}
              nodeId={nodeId}
              containerId={containerId}
              folderId={folderId}
              order={orders?.get(elementId)}
            />
          );
        })}
        {/* 占位条排在 DOM 末尾，位置由 `order` 决定：落点换来换去也是同一个元素，回流有过渡 */}
        {placeholderOrder !== undefined && <DropPlaceholder order={placeholderOrder} />}
      </div>
    </SortableContext>
  );
}
