import { CircleCheck, CircleX, Info, Loader2, TriangleAlert } from 'lucide-react';
import type * as React from 'react';

import { cn } from '../utils';

export type NoticeTone = 'info' | 'success' | 'warning' | 'error';

const TONES: Record<NoticeTone, { icon: typeof Info; className: string }> = {
  info: { icon: Info, className: 'bg-muted/60 text-muted-foreground' },
  success: { icon: CircleCheck, className: 'bg-success-soft text-success' },
  warning: { icon: TriangleAlert, className: 'bg-warning-soft text-warning' },
  error: { icon: CircleX, className: 'bg-destructive/10 text-destructive' },
};

export interface NoticeProps {
  tone: NoticeTone;
  testId?: string;
  /** 结果未定（还在连接、处理中）时用转圈代替图标。 */
  spinner?: boolean;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

function Notice({ tone, testId, spinner = false, action, className, children }: NoticeProps) {
  const { icon: Icon, className: toneClassName } = TONES[tone];
  return (
    <div
      data-slot="notice"
      data-tone={tone}
      data-testid={testId}
      role={tone === 'error' ? 'alert' : undefined}
      className={cn(
        'flex flex-wrap items-start gap-2 rounded-lg p-2 text-xs',
        toneClassName,
        className
      )}
    >
      {spinner ? (
        <Loader2 className="mt-px size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      ) : (
        <Icon className="mt-px size-3.5 shrink-0" />
      )}
      <div className="min-w-0 flex-1 space-y-1">{children}</div>
      {/* 窄屏动作另起一行右对齐，避免把正文挤成两三个字一行。 */}
      {action ? (
        <div className="flex w-full justify-end self-center sm:w-auto">{action}</div>
      ) : null}
    </div>
  );
}

export { Notice };
