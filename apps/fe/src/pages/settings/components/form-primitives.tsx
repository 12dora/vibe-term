// 设置页共用的信息行：nodes/https 与 remote-access 两处同一版式，仅标签列宽不同。

import type { ReactNode } from 'react';

/** 信息行的标签列宽：向导用窄列，https 区块的标签更长用宽列。 */
type InfoLabelWidth = 'narrow' | 'wide';

const INFO_LABEL_WIDTH: Record<InfoLabelWidth, string> = {
  narrow: 'w-24',
  wide: 'w-28',
};

export interface InfoRowProps {
  label: string;
  testId?: string;
  labelWidth?: InfoLabelWidth;
  children: ReactNode;
}

export function InfoRow({ label, testId, labelWidth = 'wide', children }: InfoRowProps) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className={`${INFO_LABEL_WIDTH[labelWidth]} shrink-0 text-xs text-muted-foreground`}>
        {label}
      </span>
      <span className="min-w-0 break-all text-xs" data-testid={testId}>
        {children}
      </span>
    </div>
  );
}
