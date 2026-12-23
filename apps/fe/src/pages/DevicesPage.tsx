// 设备页。默认是概览：每台机器一张卡片（负载、延迟、正在跑的窗口），离线的收成一行；
// 「整理」切到分组列表，在那里拖拽节点与设备。分组只有一层，里面放整个 node。
// standalone / mesh 列表还没回来时只有一个 self 条目。
//
// 分组布局只存在 entry 自己的库里，所有 `/api/device-folders/*` 请求都在本页顶层的 runtime
// 上发（见 `devices/use-device-folders.ts`），远端 node 的运行时里不发这类请求。
//
// 宽度 / 内边距只由 `DevicesPageContainer` 一处负责：loading、空态、错误态、就绪态共用，
// 内层面板一律 `w-full`，不再各自套 max-width / padding。

import { useInventoryReadiness } from '@/node/inventory-readiness';
import { useMeshNodes, useSharedAuthMode } from '@/node/mesh-nodes';
import { SELF_NODE_ID } from '@vibeterm/api-client';
import { DeviceManagementActions } from '@vibeterm/panels/device-management';
import { Button } from '@vibeterm/ui/button';
import { IconTooltip } from '@vibeterm/ui/icon-tooltip';
import { ArrowUpDown, Check, FolderPlus, Loader2 } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AddDeviceMenu } from './devices/add-device-menu';
import { useAddDeviceTargets } from './devices/add-device-targets';
import { DeviceFoldersView } from './devices/device-folders-view';
import { pruneDeviceSnapshots } from './devices/device-snapshot-store';
import { DevicesActionsMenu } from './devices/devices-actions-menu';
import { type NodeDeviceGroupEntry, toNodeDeviceGroups } from './devices/node-group-state';
import { NodeUpgradeGate } from './devices/node-upgrade-controls';
import { NodeUpgradeContext, createNodeUpgradeStore } from './devices/node-upgrade-store';
import {
  setDevicesOrganizing,
  toggleDevicesOrganizing,
  useDevicesOrganizing,
  useDevicesPageCommands,
} from './devices/page-commands';
import { PendingNodeGroups, missingPendingCount } from './devices/pending-node-groups';

/** standalone（以及 mesh 列表还没回来时）唯一的那个分组：本机自己。 */
function selfGroup(name: string): NodeDeviceGroupEntry {
  return {
    id: SELF_NODE_ID,
    runtimeNodeId: SELF_NODE_ID,
    name,
    online: true,
    loggedIn: true,
    isSelf: true,
    inventory: null,
    reach: null,
    rttMs: null,
    lastSeenAt: null,
  };
}

export function DevicesPageContainer({ children }: { children: ReactNode }) {
  return (
    <div
      data-testid="devices-page-container"
      className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-3 px-4 py-3 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:px-6 sm:py-5 xl:max-w-7xl"
    >
      {children}
    </div>
  );
}

function DevicesBody({
  meshEnabled,
  entryNodeId,
}: {
  meshEnabled: boolean;
  entryNodeId: string | null;
}) {
  const { t } = useTranslation();
  // standalone 下一个 `/api/mesh/*` 请求都不发
  const mesh = useMeshNodes({ enabled: meshEnabled });
  const { nodes, pendingMemberIds } = mesh;
  const readiness = useInventoryReadiness();
  const [upgrades] = useState(createNodeUpgradeStore);
  // 待同步成员多半已经在成员集里（成员集由证书驱动）：这些行就地画占位，不再另补匿名分组。
  const pendingIds = useMemo(
    () => (pendingMemberIds === null ? undefined : new Set(pendingMemberIds)),
    [pendingMemberIds]
  );
  const meshGroups = useMemo(
    () => (meshEnabled ? toNodeDeviceGroups(nodes, entryNodeId, pendingIds) : []),
    [meshEnabled, nodes, entryNodeId, pendingIds]
  );
  const missingPending = useMemo(
    () =>
      missingPendingCount({
        pendingMemberIds,
        listedIds: new Set(nodes.map((node) => node.id)),
      }),
    [pendingMemberIds, nodes]
  );
  const selfName = t('device.addTo.self');
  const groups = useMemo(
    () => (meshGroups.length > 0 ? meshGroups : [selfGroup(selfName)]),
    [meshGroups, selfName]
  );

  // 节点列表**到齐**后才清掉已不在 mesh 里的节点的离线快照（standalone 只留 self）：
  // 一份还在同步中的列表里缺的正是那些节点，照着它清会把它们的快照一并抹掉。
  const { ready } = readiness;
  useEffect(() => {
    if (meshEnabled && !ready) return;
    pruneDeviceSnapshots(groups.map((group) => group.runtimeNodeId));
  }, [meshEnabled, ready, groups]);

  // 成员还没到齐时本机那一张照常渲染（它的设备是真实的），但要按 mesh 画并把缺的节点
  // 摆成骨架：否则一份「成功但不完整」的列表会被画成「本机是唯一成员」。
  return (
    <NodeUpgradeContext value={upgrades}>
      <DeviceFoldersView groups={groups} mesh={meshGroups.length > 0 || readiness.loading} />
      {readiness.loading && <PendingNodeGroups count={missingPending} />}
      <NodeUpgradeGate store={upgrades} mesh={mesh} />
    </NodeUpgradeContext>
  );
}

/**
 * `/api/auth/mode` 还没落地时能不能直接画主体。
 *
 * `meshEnabled` 在 mode 未知时读的是本地缓存（见 `meshEnabledOf`）：它为真就等于「上次是
 * mesh，且缓存里还留着 entry 与节点列表」，照它画即可，冷启动不必先摆一圈转菊花。
 * 没有缓存的浏览器（真·首次访问，或退回过 standalone 把缓存清了）才保留加载态——那时
 * 连 entry 是谁都不知道，画出来的只会是一个错的形态。
 *
 * mode 落地后一律以真实值为准：mesh→standalone 或 entry 换人时 `meshEnabled` / `entryNodeId`
 * 跟着变，主体按新的 props 重画（缓存本身由 `applyAuthMode` 清理）。
 */
export function devicesBodyReady(mode: { loaded: boolean; meshEnabled: boolean }): boolean {
  return mode.loaded || mode.meshEnabled;
}

export default function DevicesPage() {
  const { loaded, meshEnabled, entryNodeId } = useSharedAuthMode();

  return (
    <DevicesPageContainer>
      {devicesBodyReady({ loaded, meshEnabled }) ? (
        <DevicesBody meshEnabled={meshEnabled} entryNodeId={entryNodeId} />
      ) : (
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
        </div>
      )}
    </DevicesPageContainer>
  );
}

// Page title component
export function PageTitle() {
  const { t } = useTranslation();
  return <>{t('nav.manageDevicesShort')}</>;
}

// Page actions component
//
// 「新建分组」由页面主体登记入口（两棵子树，见 devices/page-commands.ts），没挂载就不显示；
// 「恢复默认布局」收进「更多」菜单，同样只在登记过命令时可点。全页唯一的「+」：只要登记过
// ready 节点就恒定展开下拉（「添加远程节点」与各节点目标都在里面，单节点也不再走快捷路径）；
// 一个都没登记（standalone / 单面板）时退回派发全局事件，与旧行为一致。
//
// 「更多」里的文件传输 / 端口映射自带节点列表，与页面主体无关，因此恒定可见。
export function PageActions() {
  const { t } = useTranslation();
  const targets = useAddDeviceTargets();
  const commands = useDevicesPageCommands();
  const organizing = useDevicesOrganizing();
  const organizeLabel = t(
    organizing ? 'devices.folders.doneOrganizing' : 'devices.folders.organize'
  );

  useEffect(() => () => setDevicesOrganizing(false), []);

  return (
    <div className="flex items-center gap-0.5">
      {commands && (
        <>
          <Button
            variant={organizing ? 'secondary' : 'ghost'}
            size="sm"
            data-testid="devices-organize-toggle"
            aria-label={organizeLabel}
            title={organizeLabel}
            className="max-sm:w-7 max-sm:px-0"
            aria-pressed={organizing}
            onClick={toggleDevicesOrganizing}
          >
            {organizing ? <Check className="size-3.5" /> : <ArrowUpDown className="size-3.5" />}
            <span className="hidden sm:inline">{organizeLabel}</span>
          </Button>
          <IconTooltip label={t('devices.folders.newFolder')}>
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="devices-new-folder"
              aria-label={t('devices.folders.newFolder')}
              onClick={commands.newFolder}
            >
              <FolderPlus className="h-4 w-4" />
            </Button>
          </IconTooltip>
        </>
      )}
      {targets.length > 0 ? <AddDeviceMenu targets={targets} /> : <DeviceManagementActions />}
      <DevicesActionsMenu onResetLayout={commands?.resetLayout} layoutBusy={commands?.layoutBusy} />
    </div>
  );
}
