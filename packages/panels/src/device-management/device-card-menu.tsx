// 设备的「更多」菜单与侧栏可见性状态：整理模式的设备行与概览卡片共用。
// 菜单项拆成无 hook 的 `DeviceCardMenuList`，便于单测直接断言 Base UI 分组契约与复选项无障碍属性。

import { useMutation } from '@tanstack/react-query';
import { testDeviceConnection } from '@vibeterm/api-client';
import type { Device } from '@vibeterm/shared';
import {
  isSidebarDeviceVisible,
  isSidebarFilesVisible,
  sidebarDeviceVisibilityKey,
} from '@vibeterm/stores';
import { useRuntime, useUIStore } from '@vibeterm/stores/react';
import { Button } from '@vibeterm/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@vibeterm/ui/dropdown-menu';
import type { TFunction } from 'i18next';
import {
  FolderClosed,
  FolderCog,
  MoreHorizontal,
  PanelsTopLeft,
  Pencil,
  Trash2,
  Zap,
} from 'lucide-react';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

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
  /** 排在最前的内容：概览卡片放系统信息与打开 / 新建窗口 / 连接等动作 */
  lead?: ReactNode;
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
  lead,
}: DeviceCardMenuListProps) {
  return (
    <>
      {lead}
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
          {t('settings.files.roots')}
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

export interface DeviceCardMenuProps
  extends Pick<
    DeviceCardMenuListProps,
    'device' | 'nodeId' | 'hasRoots' | 'onEdit' | 'onDelete' | 'onOpenFiles' | 'lead'
  > {
  offline?: boolean;
  /** 按钮的无障碍名称里写谁：缺省是设备，代表整台机器时是节点 */
  ownerName?: string;
  size?: 'icon-sm' | 'icon-xs';
}

export function DeviceCardMenu({
  size = 'icon-sm',
  offline = false,
  ownerName,
  ...props
}: DeviceCardMenuProps) {
  const { t } = useTranslation();
  const runtime = useRuntime();
  const { device, nodeId, hasRoots } = props;
  const sidebar = useDeviceSidebarVisibility(nodeId, device.id, hasRoots);

  const testConnection = useMutation({
    mutationFn: () => testDeviceConnection(device.id, t('common.error'), runtime.apiClient),
    onSuccess: (payload) => {
      toast.success(payload.message ?? t('common.success'));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('common.error'));
    },
  });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size={size}
            className="shrink-0"
            data-testid={`device-card-actions-${device.id}`}
            aria-label={`${ownerName ?? device.name} ${t('devices.menu.more')}`}
            title={t('devices.menu.more')}
          />
        }
      >
        <MoreHorizontal className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <DeviceCardMenuList
          {...props}
          t={t}
          offline={offline}
          testPending={testConnection.isPending}
          sidebar={sidebar}
          onTest={() => testConnection.mutate()}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DeviceVisibilityItem({ device, nodeId }: { device: Device; nodeId: string }) {
  const { t } = useTranslation();
  const sidebar = useDeviceSidebarVisibility(nodeId, device.id, false);
  return (
    <DropdownMenuCheckboxItem
      data-testid={`device-card-sidebar-${device.id}`}
      checked={sidebar.sidebarVisible}
      title={t('device.sidebar.terminalHint')}
      onCheckedChange={(checked) => sidebar.onSidebarVisibleChange(Boolean(checked))}
    >
      <PanelsTopLeft className="h-4 w-4" />
      <span className="min-w-0 truncate">{device.name}</span>
    </DropdownMenuCheckboxItem>
  );
}

/** 离线节点的「更多」：只剩本浏览器的侧栏显示偏好可改，每台已知设备一项。 */
export function OfflineNodeMenu({
  nodeId,
  name,
  devices,
}: {
  nodeId: string;
  name: string;
  devices: readonly Device[];
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            data-testid={`devices-offline-actions-${nodeId}`}
            aria-label={`${name} ${t('devices.menu.more')}`}
            title={t('devices.menu.more')}
          />
        }
      >
        <MoreHorizontal className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('device.sidebar.group')}</DropdownMenuLabel>
          {devices.map((device) => (
            <DeviceVisibilityItem key={device.id} device={device} nodeId={nodeId} />
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
