// 设备管理面板：设备卡片网格（节点内可拖拽排序，见 device-grid）+ 新建对话框 + 空态/加载/错误态；
// 每张卡片的编辑与删除由 DeviceCardHost 自己管，数据与拖拽状态在 useDeviceManagementState。
// 「添加设备」既可经全局事件（缺省监听，多面板宿主可关）也可经 ref 命令式打开。
//
// `offline`：所属节点离线。不再拉列表，卡片来自 query 缓存里最近一次成功的列表，缓存也没有时
// 退回宿主给的 `fallbackDevices`（本地快照 / 节点 inventory）；卡片带 offline 标记、排序禁用。
// 宽度与内边距由页面级容器统一负责，本面板只是 `w-full`。

import { devicesQueryKey as defaultDevicesQueryKey } from '@vibeterm/api-client';
import type { Device, DeviceType } from '@vibeterm/shared';
import { useRuntime, useUIStore } from '@vibeterm/stores/react';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { Card, CardContent } from '@vibeterm/ui/card';
import { ChevronRight, Monitor, Plus } from 'lucide-react';
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { DeviceConnectionAdapter } from '../device-connection';
import { DeviceCardSkeleton } from './device-card-skeleton';
import { DeviceDialog } from './device-dialog';
import { DeviceGrid } from './device-grid';
import {
  describeDeviceLoadError,
  deviceLoadErrorMessageKey,
  unreachableReasonKey,
} from './device-load-error';
import type { DeviceNodeContext } from './device-node-context';
import { type AddDevicePreset, OPEN_ADD_DEVICE_EVENT, addDevicePresetFromEvent } from './events';
import { useDeviceManagementState } from './use-device-management-state';

export interface DeviceManagementPanelHandle {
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

export function nodeCollapseKey(runtimeNodeId: string): string {
  return `node:${runtimeNodeId}`;
}

export interface DeviceManagementPanelProps {
  /** 设备列表查询 key；多实例宿主按 gateway 区分，缺省与既有共享缓存一致 */
  devicesQueryKey?: readonly unknown[];
  /** 是否监听全局 OPEN_ADD_DEVICE_EVENT 打开新建对话框；多面板宿主可关掉改用 ref 控制 */
  listenOpenAddDeviceEvent?: boolean;
  /** 该面板所展示的 node；缺省视为 entry 自身 */
  nodeContext?: DeviceNodeContext;
  /** 有它卡片才显示真实连接/断开开关；没有时退化为只有「打开」 */
  connection?: DeviceConnectionAdapter;
  /** 所属节点离线：不拉列表，卡片来自缓存 / fallbackDevices，并带 offline 标记 */
  offline?: boolean;
  /** 离线且缓存里没有列表时用的设备（本地快照 / 节点 inventory） */
  fallbackDevices?: readonly Device[];
  /** 每次成功拿到设备列表时回调（宿主用来写离线快照） */
  onDevicesLoaded?: (devices: Device[]) => void;
  /** 节点分组头（由聚合宿主传入）；缺省时按 standalone 渲染，不显示头部 */
  nodeHeader?: ReactNode;
  /** 整理模式：为 true 时才展示设备拖拽排序把手（仍受 reorderDisabled 约束） */
  organizing?: boolean;
  className?: string;
  ref?: Ref<DeviceManagementPanelHandle>;
}

/** 加载失败的一张卡：文案按失败性质分档，节点打不通且原因认得出时带上翻译后的原因。 */
function LoadErrorCard({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useTranslation();
  const info = describeDeviceLoadError(error);
  const reasonKey = unreachableReasonKey(info.reason);
  const text = reasonKey
    ? t('device.loadFailedUnreachableReason', { reason: t(reasonKey) })
    : t(deviceLoadErrorMessageKey(info.kind));
  return (
    <Card size="sm" className="vibeterm-reveal">
      <CardContent className="space-y-3 py-10 text-center" data-testid="devices-load-error">
        <p className="text-sm text-destructive" data-error-kind={info.kind}>
          {text}
        </p>
        <Button variant="outline" size="sm" data-testid="devices-load-retry" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      </CardContent>
    </Card>
  );
}

function EmptyState({ onAdd }: { onAdd: () => void }) {
  const { t } = useTranslation();
  return (
    <Card size="sm" className="vibeterm-reveal">
      <CardContent className="space-y-3 py-8 text-center">
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-muted">
          <Monitor className="h-5 w-5 text-muted-foreground" />
        </div>
        <div className="space-y-0.5">
          <h2 className="text-sm font-medium">{t('device.noDevices')}</h2>
          <p className="text-xs text-muted-foreground">{t('device.addDevice')}</p>
        </div>
        <Button variant="default" size="sm" data-testid="devices-add-empty" onClick={onAdd}>
          <Plus className="h-4 w-4" />
          {t('device.addDevice')}
        </Button>
      </CardContent>
    </Card>
  );
}

function OfflineEmptyState() {
  const { t } = useTranslation();
  return (
    <div
      data-testid="devices-offline-empty"
      className="rounded-lg border border-dashed border-border/60 bg-muted/20 px-3 py-3 text-xs text-muted-foreground/70"
    >
      {t('devices.nodes.noKnownDevices')}
    </div>
  );
}

function useAddDeviceDialog(
  ref: Ref<DeviceManagementPanelHandle> | undefined,
  listenOpenAddDeviceEvent: boolean,
  offline: boolean
) {
  // null = 未打开；对象里带本次打开的预选类型（对话框每次都是新挂载，预选自然跟着重置）。
  const [addDialog, setAddDialog] = useState<{ initialType?: DeviceType } | null>(null);
  const openAddDevice = useCallback(
    (preset?: AddDevicePreset) => setAddDialog({ initialType: preset?.type }),
    []
  );
  const closeAddDevice = useCallback(() => setAddDialog(null), []);

  useImperativeHandle(ref, () => ({ openAddDevice }), [openAddDevice]);
  useEffect(
    () => subscribeOpenAddDevice(listenOpenAddDeviceEvent, openAddDevice),
    [listenOpenAddDeviceEvent, openAddDevice]
  );
  useEffect(() => {
    if (offline) setAddDialog(null);
  }, [offline]);

  return { addDialog, openAddDevice, closeAddDevice };
}

function NodeCollapseToggle({
  runtimeNodeId,
  expanded,
  onToggle,
}: {
  runtimeNodeId: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const label = expanded ? t('common.collapse') : t('common.expand');
  return (
    <button
      type="button"
      data-testid={`devices-node-toggle-${runtimeNodeId}`}
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-(--vibeterm-motion-fast) ease-out hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
    >
      <ChevronRight
        aria-hidden="true"
        className={cn(
          'size-3.5 transition-transform duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none',
          expanded && 'rotate-90'
        )}
      />
    </button>
  );
}

function NodeGroupLayout({
  runtimeNodeId,
  nodeHeader,
  singleRow,
  collapsible,
  children,
}: {
  runtimeNodeId: string;
  nodeHeader?: ReactNode;
  singleRow: boolean;
  collapsible: boolean;
  children: ReactNode;
}) {
  const collapseKey = nodeCollapseKey(runtimeNodeId);
  const expanded = useUIStore((s) => s.deviceFolderExpanded[collapseKey] ?? true);
  const setDeviceFolderExpanded = useUIStore((s) => s.setDeviceFolderExpanded);
  const toggleExpanded = useCallback(
    () => setDeviceFolderExpanded(collapseKey, !expanded),
    [setDeviceFolderExpanded, collapseKey, expanded]
  );

  if (nodeHeader == null || nodeHeader === false) {
    return <>{children}</>;
  }

  const headerSlot = (
    <div
      data-testid={`devices-node-header-slot-${runtimeNodeId}`}
      className={cn(
        'min-w-0',
        singleRow && 'shrink-0 @md:w-[32%] @md:max-w-[32%]',
        collapsible && 'flex items-center gap-1'
      )}
    >
      {collapsible && (
        <NodeCollapseToggle
          runtimeNodeId={runtimeNodeId}
          expanded={expanded}
          onToggle={toggleExpanded}
        />
      )}
      <div className={cn('min-w-0', collapsible && 'flex-1')}>{nodeHeader}</div>
    </div>
  );

  return (
    <div
      data-testid={singleRow ? `devices-node-single-row-${runtimeNodeId}` : undefined}
      className={cn(
        'flex min-w-0 flex-col gap-1.5',
        singleRow && '@md:flex-row @md:items-center @md:gap-3'
      )}
    >
      {headerSlot}
      <div hidden={collapsible && !expanded} className="min-w-0 flex-1">
        {children}
      </div>
    </div>
  );
}

function DevicePanelBody({
  state,
  organizing,
  card,
  offline,
  onAdd,
}: {
  state: ReturnType<typeof useDeviceManagementState>;
  organizing: boolean;
  card: {
    queryKey: readonly unknown[];
    nodeContext: DeviceNodeContext;
    connection?: DeviceConnectionAdapter;
    offline: boolean;
  };
  offline: boolean;
  onAdd: () => void;
}) {
  if (state.status === 'error') {
    return <LoadErrorCard error={state.error} onRetry={state.retry} />;
  }
  if (state.status !== 'ready') {
    return <DeviceCardSkeleton />;
  }
  if (state.devices.length > 0) {
    return <DeviceGrid state={state} organizing={organizing} card={card} />;
  }
  return offline ? <OfflineEmptyState /> : <EmptyState onAdd={onAdd} />;
}

export function DeviceManagementPanel({
  devicesQueryKey = defaultDevicesQueryKey,
  listenOpenAddDeviceEvent = true,
  nodeContext,
  connection,
  offline = false,
  fallbackDevices,
  onDevicesLoaded,
  nodeHeader,
  organizing = false,
  className,
  ref,
}: DeviceManagementPanelProps) {
  const runtime = useRuntime();
  const { addDialog, openAddDevice, closeAddDevice } = useAddDeviceDialog(
    ref,
    listenOpenAddDeviceEvent,
    offline
  );
  const resolvedNodeContext = useMemo<DeviceNodeContext>(
    () => nodeContext ?? { runtimeNodeId: runtime.nodeId, name: '', isSelf: true },
    [nodeContext, runtime.nodeId]
  );
  const state = useDeviceManagementState({
    devicesQueryKey,
    offline,
    fallbackDevices,
    onDevicesLoaded,
  });
  const card = useMemo(
    () => ({ queryKey: devicesQueryKey, nodeContext: resolvedNodeContext, connection, offline }),
    [devicesQueryKey, resolvedNodeContext, connection, offline]
  );

  const hasHeader = nodeHeader != null && nodeHeader !== false;
  const ready = state.status === 'ready';

  return (
    <div
      className={cn(
        '@container flex w-full min-w-0 flex-col',
        hasHeader ? 'gap-1.5' : 'gap-3',
        className
      )}
      data-testid="devices-page"
    >
      <NodeGroupLayout
        runtimeNodeId={resolvedNodeContext.runtimeNodeId}
        nodeHeader={nodeHeader}
        singleRow={ready && state.devices.length === 1}
        collapsible={ready && state.devices.length > 1}
      >
        <DevicePanelBody
          state={state}
          organizing={organizing}
          card={card}
          offline={offline}
          onAdd={() => openAddDevice()}
        />
      </NodeGroupLayout>

      {addDialog && !offline && (
        <DeviceDialog
          mode="create"
          initialType={addDialog.initialType}
          nodeContext={resolvedNodeContext}
          queryKey={devicesQueryKey}
          offline={offline}
          onClose={closeAddDevice}
        />
      )}
    </div>
  );
}
