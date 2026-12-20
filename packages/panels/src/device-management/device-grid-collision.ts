// 拖出设备列表后不再排序。纵向容差只取决于行高，避免宽屏拖到列表外仍命中末行。
import { closestCenter } from '@dnd-kit/core';
import type { ClientRect, CollisionDetection } from '@dnd-kit/core';

/** 卡片很小时的兜底半径，保证短距离内仍能触发避让 */
export const DEVICE_GRID_MIN_PROXIMITY_RADIUS = 96;

function centerOf(rect: ClientRect) {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

export function deviceGridProximityRadius(rect: ClientRect): number {
  return Math.max(DEVICE_GRID_MIN_PROXIMITY_RADIUS, Math.hypot(rect.width, rect.height) / 2);
}

export const deviceGridCollisionDetection: CollisionDetection = (args) => {
  if (!args.pointerCoordinates) return closestCenter(args);

  const activeId = String(args.active.id);
  const activeCenter = centerOf(args.collisionRect);
  const radius = deviceGridProximityRadius(args.collisionRect);

  const candidates = args.droppableContainers.filter((container) => {
    if (String(container.id) === activeId) return true;
    const rect = args.droppableRects.get(container.id);
    if (!rect) return false;
    const center = centerOf(rect);
    if (
      Math.abs(center.y - activeCenter.y) > Math.max(rect.height, DEVICE_GRID_MIN_PROXIMITY_RADIUS)
    )
      return false;
    return Math.hypot(center.x - activeCenter.x, center.y - activeCenter.y) <= radius;
  });

  return closestCenter({ ...args, droppableContainers: candidates });
};
