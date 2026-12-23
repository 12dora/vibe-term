// 本机卡的版式零件：四段共用的小节标题，与提示条右侧的动作按钮。

import { Button } from '@vibeterm/ui/button';
import type { ReactNode } from 'react';

export function CardSection({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3" data-testid={testId}>
      <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

export function NoticeAction({
  label,
  testId,
  disabled = false,
  onClick,
  data,
}: {
  label: string;
  testId: string;
  disabled?: boolean;
  onClick: () => void;
  /** 额外的 `data-*` 抓手：「接入本机中继」要把预填地址带在按钮上。 */
  data?: Record<string, string>;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
      {...data}
    >
      {label}
    </Button>
  );
}
