// 设备行（设备页的整理模式）：把手、图标、名称与 SSH 目标，右侧「连接 / 打开 / 更多」。
// 侧栏显示（终端 / 文件）收进更多菜单作为 checkbox 项（见 device-card-menu）；
// `offline`：所属节点离线，列表来自最近一次快照——虚线边框与灰显，不再重复每行「节点离线」徽标
// （节点级状态已由父分组展示），编辑 / 删除 / 测试 / 目录配置禁用，连接开关仍可发起手动尝试。

import type { Device } from '@vibeterm/shared';
import { hostAppPath } from '@vibeterm/stores';
import { useRuntime } from '@vibeterm/stores/react';
import { cn } from '@vibeterm/ui';
import { buttonVariants } from '@vibeterm/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@vibeterm/ui/tooltip';
import { ArrowUpRight, Globe, Monitor, Network } from 'lucide-react';
import { type CSSProperties, type ReactNode, memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import type { DeviceConnectionAdapter } from '../device-connection';
import { DeviceStatusBadge } from '../device-status-badge';
import { DeviceFilesModal } from '../settings/device-files-modal';
import { DeviceCardConnectToggle } from './device-card-connect-toggle';
import { DeviceCardMenu } from './device-card-menu';
import {
  type DeviceNodeContext,
  deviceDisplayKind,
  isRemoteDeviceKind,
} from './device-node-context';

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

/** SSH 目标只对 SSH 设备有信息量；本地设备不渲染副标题。 */
export function sshTarget(device: Device): string | null {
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

  const openFilesModal = () => {
    setFilesModalMounted(true);
    setFilesModalOpen(true);
  };

  const kind = deviceDisplayKind(device.type, nodeContext);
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
          'w-full overflow-hidden rounded-lg border border-border/60 bg-card text-card-foreground transition-[background-color,border-color,box-shadow,opacity] duration-(--vibeterm-motion-standard) ease-out hover:border-border hover:bg-accent/25 motion-reduce:transition-none',
          offline &&
            'border-dashed bg-muted/20 opacity-75 hover:border-border/60 hover:bg-muted/20',
          className
        )}
      >
        <div className="flex items-center gap-2 px-2.5 py-2">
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
            {!offline && <DeviceStatusBadge deviceId={device.id} />}
          </div>

          <div className="flex shrink-0 items-center gap-1">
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
