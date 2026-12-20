// 设备行的加载占位：与真实列表同一套单列容器、同样的行高与圆角，
// 只是虚线空行加一行「加载中」，列表到达时不产生高度跳动。

import { cn } from '@vibeterm/ui';
import { useTranslation } from 'react-i18next';

/** 骨架与真实列表共用同一套单列全宽容器类。 */
export const DEVICE_GRID_CLASS = 'flex flex-col gap-1.5';

export interface DeviceCardSkeletonProps {
  /** 占位行数量；缺省一行。 */
  count?: number;
  className?: string;
}

function slotKeys(count: number): string[] {
  return Array.from({ length: Math.max(1, count) }, (_, index) => `device-skeleton-${index}`);
}

export function DeviceCardSkeleton({ count = 1, className }: DeviceCardSkeletonProps) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="devices-loading"
      className={cn(DEVICE_GRID_CLASS, 'vibeterm-fade', className)}
    >
      {slotKeys(count).map((key) => (
        <div
          key={key}
          aria-hidden="true"
          className="flex h-11 w-full items-center justify-center rounded-lg border border-dashed border-border/60 bg-muted/20 px-3 text-xs text-muted-foreground"
        >
          {t('common.loading')}
        </div>
      ))}
    </div>
  );
}
