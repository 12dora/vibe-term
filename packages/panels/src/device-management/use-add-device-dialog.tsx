// 「添加设备」对话框的打开入口：ref 命令式（多节点聚合宿主）与全局事件（单面板宿主）。

import type { DeviceType } from '@vibeterm/shared';
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useState,
} from 'react';
import { DeviceDialog } from './device-dialog';
import type { DeviceNodeContext } from './device-node-context';
import { type AddDevicePreset, OPEN_ADD_DEVICE_EVENT, addDevicePresetFromEvent } from './events';

export interface AddDeviceHandle {
  /** `preset` 预选设备类型（如 SSH 引导路径）；不给就用对话框默认值。 */
  openAddDevice(preset?: AddDevicePreset): void;
}

/**
 * 全局「添加设备」事件的订阅；`enabled` 为 false 时**不注册任何监听**，
 * 供聚合宿主（每个 node 一个面板）避免一次事件同时弹开所有面板的对话框。
 * 事件 detail 里的预选类型一并透出，standalone 兜底路径与 ref 路径行为一致。
 */
export function subscribeOpenAddDevice(
  enabled: boolean,
  onOpen: (preset?: AddDevicePreset) => void
): (() => void) | undefined {
  if (!enabled) return undefined;
  const listener = (event: Event) => onOpen(addDevicePresetFromEvent(event));
  window.addEventListener(OPEN_ADD_DEVICE_EVENT, listener);
  return () => window.removeEventListener(OPEN_ADD_DEVICE_EVENT, listener);
}

export function useAddDeviceDialog({
  ref,
  listen,
  offline = false,
  nodeContext,
  queryKey,
}: {
  ref: Ref<AddDeviceHandle> | undefined;
  /** 是否监听全局 OPEN_ADD_DEVICE_EVENT；多面板宿主可关掉改用 ref 控制 */
  listen: boolean;
  offline?: boolean;
  nodeContext: DeviceNodeContext;
  queryKey: readonly unknown[];
}): { openAddDevice: (preset?: AddDevicePreset) => void; dialog: ReactNode } {
  // null = 未打开；对象里带本次打开的预选类型（对话框每次都是新挂载，预选自然跟着重置）。
  const [request, setRequest] = useState<{ initialType?: DeviceType } | null>(null);
  const openAddDevice = useCallback(
    (preset?: AddDevicePreset) => setRequest({ initialType: preset?.type }),
    []
  );

  useImperativeHandle(ref, () => ({ openAddDevice }), [openAddDevice]);
  useEffect(() => subscribeOpenAddDevice(listen, openAddDevice), [listen, openAddDevice]);
  useEffect(() => {
    if (offline) setRequest(null);
  }, [offline]);

  const dialog =
    request && !offline ? (
      <DeviceDialog
        mode="create"
        initialType={request.initialType}
        nodeContext={nodeContext}
        queryKey={queryKey}
        offline={offline}
        onClose={() => setRequest(null)}
      />
    ) : null;
  return { openAddDevice, dialog };
}
