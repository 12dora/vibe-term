// 设备列表的交互状态：首屏逐项入场的收尾、拖拽重排的乐观更新；数据来自 `use-device-list`。

import type { DragEndEvent } from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type DevicesResponse, reorderDevices } from '@vibeterm/api-client';
import type { Device } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { staggerItemStyle } from '@vibeterm/ui/motion';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { reorderDevicesOptimistically } from '../device-tree/device-reorder';
import { type DeviceListOptions, useDeviceList } from './use-device-list';

/** 首屏逐项入场的延迟档位上限（35ms/档），超出的卡片与最后一档同时进场 */
const STAGGER_MAX_INDEX = 11;
/** 入场动画兜底：animationend 没等到（隐藏标签页等）也在此之后摘掉 stagger 类 */
const STAGGER_FALLBACK_MS = 1500;

/**
 * 首屏逐项入场。只做拿到的第一批设备，动画跑完就摘掉 stagger 类：之后 refetch / 重排 /
 * 状态更新都不再重放（DOM 节点被移动时 CSS 动画会重新触发，摘掉类是唯一稳妥的办法）。
 */
function useStaggeredEntrance(loaded: Device[] | undefined) {
  const initialBatchRef = useRef<ReadonlySet<string> | null>(null);
  if (initialBatchRef.current === null && loaded) {
    initialBatchRef.current = new Set(loaded.map((device) => device.id));
  }
  const initialBatch = initialBatchRef.current;
  const [entered, setEntered] = useState(false);
  const enteredCountRef = useRef(0);

  useEffect(() => {
    if (!initialBatch || entered) return;
    if (initialBatch.size === 0) {
      setEntered(true);
      return;
    }
    const timer = window.setTimeout(() => setEntered(true), STAGGER_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [initialBatch, entered]);

  const onAnimationEnd = useCallback(() => {
    if (!initialBatch || entered) return;
    enteredCountRef.current += 1;
    if (enteredCountRef.current >= initialBatch.size) setEntered(true);
  }, [initialBatch, entered]);

  const staggerStyle = useCallback(
    (deviceId: string, index: number) =>
      !entered && initialBatch?.has(deviceId)
        ? staggerItemStyle(Math.min(index, STAGGER_MAX_INDEX))
        : undefined,
    [entered, initialBatch]
  );

  return { entered, onAnimationEnd, staggerStyle };
}

export function useDeviceManagementState(options: DeviceListOptions) {
  const { devicesQueryKey, offline } = options;
  const { t } = useTranslation();
  const runtime = useRuntime();
  const queryClient = useQueryClient();
  const { loaded, isPlaceholderData, ...list } = useDeviceList(options);
  const { entered, onAnimationEnd, staggerStyle } = useStaggeredEntrance(loaded);

  const reorderMutation = useMutation({
    mutationFn: (deviceIds: string[]) => reorderDevices(deviceIds, runtime.apiClient),
    onMutate: async (deviceIds: string[]) => {
      await queryClient.cancelQueries({ queryKey: devicesQueryKey });
      const previous = queryClient.getQueryData<DevicesResponse>(devicesQueryKey);
      if (previous) {
        queryClient.setQueryData(devicesQueryKey, {
          devices: reorderDevicesOptimistically(previous.devices, deviceIds),
        });
      }
      return { previous };
    },
    onError: (_error, _ids, context) => {
      if (context?.previous) queryClient.setQueryData(devicesQueryKey, context.previous);
      toast.error(t('device.reorderFailed'));
    },
    onSuccess: (result) => {
      queryClient.setQueryData(devicesQueryKey, result);
    },
  });

  const deviceIds = useMemo(() => list.devices.map((device) => device.id), [list.devices]);
  const reorderMutate = reorderMutation.mutate;
  // 占位期间禁止拖拽重排：缓存里没有可回滚的基线（`getQueryData` 对占位数据返回 undefined），
  // 提交的还是一份可能过期的顺序。
  const reorderDisabled =
    offline || isPlaceholderData || reorderMutation.isPending || deviceIds.length < 2;
  const onDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (reorderDisabled || !over || active.id === over.id) return;
      const from = deviceIds.indexOf(String(active.id));
      const to = deviceIds.indexOf(String(over.id));
      if (from < 0 || to < 0) return;
      reorderMutate(arrayMove([...deviceIds], from, to));
    },
    [deviceIds, reorderMutate, reorderDisabled]
  );

  return {
    ...list,
    deviceIds,
    reorderDisabled,
    staggering: !entered,
    staggerStyle,
    onAnimationEnd,
    onDragEnd,
  };
}
