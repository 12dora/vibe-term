// 一张概览卡片共用的编辑 / 删除 / 目录对话框。它们挂在卡片上而不是菜单或浮层里：
// 浮层一失焦就卸载，对话框跟着它会当场消失。

import type { Device } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { type ReactNode, useMemo, useState } from 'react';
import { DeviceFilesModal } from '../settings/device-files-modal';
import { DeviceDeleteDialog } from './device-delete-dialog';
import { DeviceDialog } from './device-dialog';
import type { DeviceNodeContext } from './device-node-context';

export interface DeviceDialogs {
  edit: (device: Device) => void;
  remove: (device: Device) => void;
  /** 该 runtime 关了文件 UI 时缺省 */
  files?: (device: Device) => void;
}

export function useDeviceDialogs(
  nodeContext: DeviceNodeContext,
  queryKey: readonly unknown[],
  offline: boolean
): { dialogs: DeviceDialogs; element: ReactNode } {
  const { filesUi } = useRuntime().features;
  const [editing, setEditing] = useState<Device | null>(null);
  const [removing, setRemoving] = useState<Device | null>(null);
  const [filesDevice, setFilesDevice] = useState<Device | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);

  // 节点一离线就全部收起，与「添加设备」对话框一致：里面的操作都要连着节点
  if (offline && (editing || removing || filesOpen)) {
    setEditing(null);
    setRemoving(null);
    setFilesOpen(false);
  }

  const dialogs = useMemo<DeviceDialogs>(
    () => ({
      edit: setEditing,
      remove: setRemoving,
      files: filesUi
        ? (device) => {
            setFilesDevice(device);
            setFilesOpen(true);
          }
        : undefined,
    }),
    [filesUi]
  );

  const element = (
    <>
      {editing && (
        <DeviceDialog
          mode="edit"
          device={editing}
          nodeContext={nodeContext}
          queryKey={queryKey}
          onClose={() => setEditing(null)}
        />
      )}
      <DeviceDeleteDialog device={removing} queryKey={queryKey} onClose={() => setRemoving(null)} />
      {filesDevice && (
        <DeviceFilesModal
          device={filesDevice}
          nodeId={nodeContext.runtimeNodeId}
          open={filesOpen}
          onOpenChange={setFilesOpen}
        />
      )}
    </>
  );
  return { dialogs, element };
}
