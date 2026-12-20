// 设备行「更多」菜单的内容与侧栏可见性状态。
// 菜单项拆成无 hook 的 `DeviceCardMenuList`，便于单测直接断言 Base UI 分组契约与复选项无障碍属性。

import type { Device } from '@vibeterm/shared';
import {
  isSidebarDeviceVisible,
  isSidebarFilesVisible,
  sidebarDeviceVisibilityKey,
} from '@vibeterm/stores';
import { useUIStore } from '@vibeterm/stores/react';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@vibeterm/ui/dropdown-menu';
import type { TFunction } from 'i18next';
import { FolderClosed, FolderCog, PanelsTopLeft, Pencil, Trash2, Zap } from 'lucide-react';
import { useCallback } from 'react';

export interface DeviceSidebarVisibilityState {
  sidebarVisible: boolean;
  filesVisible: boolean;
  onSidebarVisibleChange: (checked: boolean) => void;
  onFilesVisibleChange: (checked: boolean) => void;
}

export function useDeviceSidebarVisibility(
  nodeId: string,
  deviceId: string,
  hasRoots: boolean
): DeviceSidebarVisibilityState {
  const visibilityKey = sidebarDeviceVisibilityKey(nodeId, deviceId);
  const sidebarVisible = useUIStore((state) =>
    isSidebarDeviceVisible(state.sidebarDeviceVisibility, nodeId, deviceId)
  );
  const setSidebarVisible = useUIStore((state) => state.setSidebarDeviceVisibility);
  const filesVisible = useUIStore((state) =>
    isSidebarFilesVisible(state.sidebarFilesVisibility, nodeId, deviceId, hasRoots)
  );
  const setFilesVisible = useUIStore((state) => state.setSidebarFilesVisibility);

  const onSidebarVisibleChange = useCallback(
    (checked: boolean) => setSidebarVisible(visibilityKey, checked),
    [setSidebarVisible, visibilityKey]
  );
  const onFilesVisibleChange = useCallback(
    (checked: boolean) => setFilesVisible(visibilityKey, checked),
    [setFilesVisible, visibilityKey]
  );

  return { sidebarVisible, filesVisible, onSidebarVisibleChange, onFilesVisibleChange };
}

export interface DeviceCardMenuListProps {
  device: Device;
  nodeId: string;
  t: TFunction;
  offline: boolean;
  testPending: boolean;
  hasRoots: boolean;
  sidebar: DeviceSidebarVisibilityState;
  onEdit: () => void;
  onTest: () => void;
  /** 缺省表示该 runtime 关了文件 UI，不给「文件」入口与文件侧栏勾选项 */
  onOpenFiles?: () => void;
  onDelete: () => void;
}

function SidebarVisibilityMenuGroup({
  deviceId,
  nodeId,
  t,
  showFiles,
  hasRoots,
  sidebar,
}: {
  deviceId: string;
  nodeId: string;
  t: TFunction;
  showFiles: boolean;
  hasRoots: boolean;
  sidebar: DeviceSidebarVisibilityState;
}) {
  const terminalHint = t('device.sidebar.terminalHint');
  const terminalHintId = `device-card-sidebar-hint-${nodeId}-${deviceId}`;
  const filesHint = hasRoots
    ? t('device.sidebar.filesHint')
    : t('device.sidebar.filesDisabledHint');
  const filesHintId = `device-card-sidebar-files-hint-${nodeId}-${deviceId}`;

  return (
    <DropdownMenuGroup data-testid={`device-card-sidebar-group-${deviceId}`}>
      <DropdownMenuLabel>{t('device.sidebar.group')}</DropdownMenuLabel>
      <DropdownMenuCheckboxItem
        data-testid={`device-card-sidebar-${deviceId}`}
        checked={sidebar.sidebarVisible}
        title={terminalHint}
        aria-describedby={terminalHintId}
        onCheckedChange={(checked) => sidebar.onSidebarVisibleChange(Boolean(checked))}
      >
        <PanelsTopLeft className="h-4 w-4" />
        <span>{t('device.sidebar.terminal')}</span>
        <span id={terminalHintId} className="sr-only">
          {terminalHint}
        </span>
      </DropdownMenuCheckboxItem>
      {showFiles && (
        <DropdownMenuCheckboxItem
          data-testid={`device-card-sidebar-files-${deviceId}`}
          checked={hasRoots && sidebar.filesVisible}
          disabled={!hasRoots}
          title={filesHint}
          aria-describedby={filesHintId}
          onCheckedChange={(checked) => sidebar.onFilesVisibleChange(Boolean(checked))}
        >
          <FolderClosed className="h-4 w-4" />
          <span>{t('device.sidebar.files')}</span>
          <span id={filesHintId} className="sr-only">
            {filesHint}
          </span>
        </DropdownMenuCheckboxItem>
      )}
    </DropdownMenuGroup>
  );
}

/** 菜单内容（无 hook，便于单测直接断言结构与无障碍属性）。 */
export function DeviceCardMenuList({
  device,
  nodeId,
  t,
  offline,
  testPending,
  hasRoots,
  sidebar,
  onEdit,
  onTest,
  onOpenFiles,
  onDelete,
}: DeviceCardMenuListProps) {
  return (
    <>
      <DropdownMenuItem
        data-testid={`device-card-edit-${device.id}`}
        onClick={onEdit}
        disabled={offline}
      >
        <Pencil className="h-4 w-4" />
        {t('common.edit')}
      </DropdownMenuItem>
      {device.type === 'ssh' && (
        <DropdownMenuItem
          data-testid={`device-card-test-${device.id}`}
          onClick={onTest}
          disabled={offline || testPending}
        >
          <Zap className="h-4 w-4" />
          {t('common.test')}
        </DropdownMenuItem>
      )}
      {onOpenFiles && (
        <DropdownMenuItem
          data-testid={`device-card-files-${device.id}`}
          onClick={onOpenFiles}
          disabled={offline}
        >
          <FolderCog className="h-4 w-4" />
          {t('files.title')}
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      {SidebarVisibilityMenuGroup({
        deviceId: device.id,
        nodeId,
        t,
        showFiles: Boolean(onOpenFiles),
        hasRoots,
        sidebar,
      })}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        data-testid={`device-card-delete-${device.id}`}
        variant="destructive"
        onClick={onDelete}
        disabled={offline}
      >
        <Trash2 className="h-4 w-4" />
        {t('common.delete')}
      </DropdownMenuItem>
    </>
  );
}
