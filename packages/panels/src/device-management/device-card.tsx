// 设备行：紧凑全宽行布局。桌面端（@container >= 44rem）按固定列宽对齐「身份 / 种类 / 会话与状态 / 操作」，
// 移动端收折为两行且保持「连接 / 打开 / 更多」始终可见。
// 侧栏显示（终端 / 文件）收进更多菜单作为 checkbox 项（见 device-card-menu）；
// `offline`：所属节点离线，列表来自最近一次快照——虚线边框与灰显，不再重复每行「节点离线」徽标
// （节点级状态已由父分组展示），编辑 / 删除 / 测试 / 目录配置禁用，连接开关仍可发起手动尝试。

import { useMutation } from '@tanstack/react-query';
import { testDeviceConnection } from '@vibeterm/api-client';
import type { Device } from '@vibeterm/shared';
import { hostAppPath } from '@vibeterm/stores';
import { useRuntime } from '@vibeterm/stores/react';
import { cn } from '@vibeterm/ui';
import { Badge } from '@vibeterm/ui/badge';
import { Button, buttonVariants } from '@vibeterm/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@vibeterm/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@vibeterm/ui/tooltip';
import { ArrowUpRight, Globe, Monitor, MoreHorizontal, Network } from 'lucide-react';
import { type CSSProperties, type ReactNode, memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import type { DeviceConnectionAdapter } from '../device-connection';
import { DeviceStatusBadge } from '../device-status-badge';
import { DeviceFilesModal } from '../settings/device-files-modal';
import { DeviceCardConnectToggle } from './device-card-connect-toggle';
import {
  DeviceCardMenuList,
  type DeviceSidebarVisibilityState,
  useDeviceSidebarVisibility,
} from './device-card-menu';
import {
  type DeviceNodeContext,
  deviceDisplayKind,
  deviceKindLabel,
  isRemoteDeviceKind,
} from './device-node-context';

export {
  DeviceCardMenuList,
  type DeviceCardMenuListProps,
  type DeviceSidebarVisibilityState,
  useDeviceSidebarVisibility,
} from './device-card-menu';

export interface DeviceCardProps {
  device: Device;
  onEdit: () => void;
  onDelete: () => void;
  /** 该设备所属 node 的展示上下文；由宿主（DeviceCardHost / 面板）注入 */
  nodeContext: DeviceNodeContext;
  /** 有它才显示真实的连接/断开开关；缺省时只留「打开」 */
  connection?: DeviceConnectionAdapter;
  /** 所属节点离线：虚线灰显 + 禁用需要远端 API 的操作 */
  offline?: boolean;
  /**
   * 该设备是否配过文件根目录（决定「文件」侧栏开关可不可用）。由宿主统一查一次文件根后下发：
   * 每行各订阅一次会把 O(设备数 × 根数) 的扫描重复几十遍。
   */
  hasRoots?: boolean;
  /** 节点内排序的把手（宿主注入），渲染在行最左 */
  dragHandle?: ReactNode;
  /** 行根节点内联样式；列表用它挂 `--vibeterm-stagger-index` 做逐项入场 */
  style?: CSSProperties;
  className?: string;
}

/** SSH 目标只对 SSH 设备有信息量；本地设备不渲染副标题，种类交给种类列。 */
function sshTarget(device: Device): string | null {
  if (device.type !== 'ssh') return null;
  return `${device.username ?? '-'}@${device.host ?? '-'}:${device.port ?? 22}`;
}

/**
 * 文本单行截断并挂 tooltip，全文保留在 `title` 上。
 * 触发器渲染成 `div`（不是默认的 `button`）：行里已有真实按钮，名称不进 Tab 序。
 */
function TruncatedLine({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger className={cn('block truncate', className)} title={text} render={<div />}>
        {text}
      </TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}

function DeviceCardIcon({ device, remote }: { device: Device; remote: boolean }) {
  return (
    <div className="relative shrink-0">
      <div className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
        {device.type === 'local' ? <Monitor className="h-4 w-4" /> : <Globe className="h-4 w-4" />}
      </div>
      {remote && (
        <span
          aria-hidden="true"
          data-testid={`device-card-remote-${device.id}`}
          className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-background bg-muted text-muted-foreground"
        >
          <Network className="h-2.5 w-2.5" />
        </span>
      )}
    </div>
  );
}

function DeviceCardMenu({
  device,
  nodeId,
  onEdit,
  onDelete,
  onOpenFiles,
  offline,
  hasRoots,
  sidebar,
}: Pick<DeviceCardProps, 'device' | 'onEdit' | 'onDelete'> & {
  nodeId: string;
  onOpenFiles?: () => void;
  offline: boolean;
  hasRoots: boolean;
  sidebar: DeviceSidebarVisibilityState;
}) {
  const { t } = useTranslation();
  const runtime = useRuntime();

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
            size="icon-sm"
            className="shrink-0"
            data-testid={`device-card-actions-${device.id}`}
            aria-label={t('devices.menu.more')}
            title={t('devices.menu.more')}
          />
        }
      >
        <MoreHorizontal className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <DeviceCardMenuList
          device={device}
          nodeId={nodeId}
          t={t}
          offline={offline}
          testPending={testConnection.isPending}
          hasRoots={hasRoots}
          sidebar={sidebar}
          onEdit={onEdit}
          onTest={() => testConnection.mutate()}
          onOpenFiles={onOpenFiles}
          onDelete={onDelete}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const DESKTOP_ROW_COLUMNS =
  '@[44rem]:grid-cols-[minmax(0,1fr)_7.5rem_8.5rem_12rem] @[56rem]:grid-cols-[minmax(0,1fr)_8.5rem_11rem_12.5rem]';
const DESKTOP_ROW_COLUMNS_NO_CONNECT =
  '@[44rem]:grid-cols-[minmax(0,1fr)_7.5rem_8.5rem_auto] @[56rem]:grid-cols-[minmax(0,1fr)_8.5rem_11rem_auto]';

export const DeviceCard = memo(function DeviceCard({
  device,
  onEdit,
  onDelete,
  nodeContext,
  connection,
  offline = false,
  hasRoots = false,
  dragHandle,
  style,
  className,
}: DeviceCardProps) {
  const { t } = useTranslation();
  const runtime = useRuntime();
  const nodeId = nodeContext.runtimeNodeId;
  const filesUi = runtime.features.filesUi;
  const [filesModalOpen, setFilesModalOpen] = useState(false);
  // 开过一次就常驻挂载，关闭动画才播得完；没开过的行一个 modal 都不挂（一页几十行）。
  const [filesModalMounted, setFilesModalMounted] = useState(false);
  const sidebar = useDeviceSidebarVisibility(nodeId, device.id, hasRoots);

  const openFilesModal = () => {
    setFilesModalMounted(true);
    setFilesModalOpen(true);
  };

  const kind = deviceDisplayKind(device.type, nodeContext);
  const kindLabel = deviceKindLabel(t, kind);
  const target = sshTarget(device);
  const devicePath = hostAppPath(runtime.host, `/devices/${device.id}`);

  return (
    <>
      <div
        data-testid="device-card"
        data-device-id={device.id}
        data-device-name={device.name}
        data-device-kind={kind}
        data-has-roots={hasRoots ? 'true' : undefined}
        data-offline={offline ? 'true' : undefined}
        style={style}
        className={cn(
          '@container w-full overflow-hidden rounded-lg border border-border/60 bg-card text-card-foreground transition-[background-color,border-color,box-shadow,opacity] duration-(--vibeterm-motion-standard) ease-out hover:border-border hover:bg-accent/25 motion-reduce:transition-none',
          offline &&
            'border-dashed bg-muted/20 opacity-75 hover:border-border/60 hover:bg-muted/20',
          className
        )}
      >
        <div
          className={cn(
            'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 px-2.5 py-2 @[44rem]:gap-x-3 @[44rem]:px-3',
            connection ? DESKTOP_ROW_COLUMNS : DESKTOP_ROW_COLUMNS_NO_CONNECT
          )}
        >
          <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
            {dragHandle}
            <DeviceCardIcon device={device} remote={isRemoteDeviceKind(kind)} />
            <div className="min-w-0 flex-1">
              <Link
                to={devicePath}
                title={device.name}
                className="block truncate text-sm font-medium leading-tight hover:underline"
              >
                {device.name}
              </Link>
              {target && (
                <TruncatedLine
                  text={target}
                  className="font-mono text-xs leading-tight text-muted-foreground"
                />
              )}
            </div>
          </div>

          <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-1.5 @[44rem]:contents">
            <div className="flex min-w-0 items-center @[44rem]:col-start-2 @[44rem]:row-start-1">
              <Badge
                variant="outline"
                data-testid={`device-card-kind-${device.id}`}
                className="max-w-full shrink px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
              >
                <span className="truncate">{kindLabel}</span>
              </Badge>
            </div>

            <div className="flex min-w-0 items-center gap-1.5 @[44rem]:col-start-3 @[44rem]:row-start-1">
              {device.session && (
                <Badge
                  variant="outline"
                  title={device.session}
                  className="max-w-full shrink px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
                >
                  <span className="truncate">{device.session}</span>
                </Badge>
              )}
              {!offline && <DeviceStatusBadge deviceId={device.id} />}
            </div>
          </div>

          <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-1 @[44rem]:col-start-4">
            {connection && (
              <DeviceCardConnectToggle
                deviceId={device.id}
                connection={connection}
                offline={offline}
              />
            )}
            <Link
              to={devicePath}
              data-testid={`device-card-open-${device.id}`}
              aria-label={t('device.open')}
              title={t('device.open')}
              className={buttonVariants({
                variant: connection ? 'ghost' : 'outline',
                size: connection ? 'icon-sm' : 'sm',
                className: 'shrink-0',
              })}
            >
              <ArrowUpRight className="h-4 w-4" />
              {connection ? null : t('device.open')}
            </Link>
            <DeviceCardMenu
              device={device}
              nodeId={nodeId}
              onEdit={onEdit}
              onDelete={onDelete}
              onOpenFiles={filesUi ? openFilesModal : undefined}
              offline={offline}
              hasRoots={hasRoots}
              sidebar={sidebar}
            />
          </div>
        </div>
      </div>
      {filesModalMounted && (
        <DeviceFilesModal
          device={device}
          nodeId={nodeId}
          open={filesModalOpen}
          onOpenChange={setFilesModalOpen}
        />
      )}
    </>
  );
});
