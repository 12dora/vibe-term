// 成员列表还在同步时，替「还没到的节点」占位。
//
// 加入中继后重启，证书已经在、状态块还没解开：此时只画本机那一组，看起来就是「别的节点没了」。
// 已经在成员列表里的那几台由各自的分组就地画占位，这里只补「列表里还没有」的那些，
// 版式与真实节点分节一致（全宽分组头 + 设备占位，上下依次排布）。

import { DeviceCardSkeleton } from '@vibeterm/panels/device-management';
import { Skeleton } from '@vibeterm/ui/skeleton';
import { useTranslation } from 'react-i18next';

/** 占位分组数量上限：待同步成员再多也不该把整页铺满。 */
export const MAX_PENDING_GROUPS = 4;

/**
 * 还得**另外**补几组占位。
 *
 * 待同步成员本身就在 `/api/mesh/nodes` 的成员集里（成员集由证书驱动），那几行已经作为分组
 * 画出来了（`nodeDeviceGroupState` 的 `pending` 档），再补一组匿名占位就成了重影。所以只给
 * 「列表里还没有」的那些补：网关下发了 id 就精确算差集，旧网关或列表一份都还没到时按一组算。
 */
export function missingPendingCount(input: {
  pendingMemberIds: string[] | null;
  listedIds: ReadonlySet<string>;
}): number {
  if (input.pendingMemberIds === null) return 1;
  return input.pendingMemberIds.filter((id) => !input.listedIds.has(id)).length;
}

export function pendingGroupKeys(count: number): string[] {
  const bounded = Math.min(MAX_PENDING_GROUPS, Math.max(0, count));
  return Array.from({ length: bounded }, (_, index) => `pending-node-${index}`);
}

export function PendingNodeGroups({ count }: { count: number }) {
  const keys = pendingGroupKeys(count);
  if (keys.length === 0) return null;
  return <PendingNodeGroupList keys={keys} />;
}

function PendingNodeGroupList({ keys }: { keys: string[] }) {
  const { t } = useTranslation();
  return (
    <div data-testid="devices-pending-nodes" className="flex w-full min-w-0 flex-col gap-4">
      {keys.map((key) => (
        <section key={key} className="flex w-full min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center justify-between gap-2 px-0.5">
            <Skeleton className="h-4 w-28" />
            <span className="inline-flex shrink-0 items-center rounded-md bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
              {t('common.loading')}
            </span>
          </div>
          <DeviceCardSkeleton />
        </section>
      ))}
    </div>
  );
}
