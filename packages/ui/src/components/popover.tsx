'use client';

import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { type ReactElement, type ReactNode, useId, useState } from 'react';

import { cn } from '../utils';

function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

/** 高度上限另让出 iOS 底部安全区，最后一行不会压在主屏指示条下面。 */
function PopoverContent({
  className,
  side = 'bottom',
  sideOffset = 4,
  align = 'center',
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<PopoverPrimitive.Positioner.Props, 'align' | 'side' | 'sideOffset'>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        className="isolate z-overlay"
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={8}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            'data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 duration-(--vibeterm-motion-standard) ease-out motion-reduce:animate-none bg-popover text-popover-foreground ring-foreground/10 max-h-[calc(var(--available-height)-var(--vibeterm-safe-area-bottom,0px))] max-w-(--available-width) origin-(--transform-origin) overflow-y-auto rounded-lg p-3 text-sm shadow-md ring-1 outline-none',
            className
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn('text-sm font-medium', className)}
      {...props}
    />
  );
}

function PopoverClose({ ...props }: PopoverPrimitive.Close.Props) {
  return <PopoverPrimitive.Close data-slot="popover-close" {...props} />;
}

/** 反相表面（浅色主题暗底 / 深色主题浅底）上的警示与错误字色。 */
const INFO_TIP_TONE_CLASS = {
  warn: 'text-amber-300 dark:text-amber-700',
  blocked: 'text-red-300 dark:text-red-700',
} as const;

/** `peek`：悬停或聚焦带出来的，移开就收；`pinned`：点出来的，要再点、Escape 或点外面才收。 */
type InfoTipState = 'closed' | 'peek' | 'pinned';

/** Base UI 的开合请求 → 下一个状态；与当前相同表示这次请求不生效。 */
function nextInfoTipState(state: InfoTipState, open: boolean, reason: string): InfoTipState {
  if (open) return reason === 'trigger-press' ? 'pinned' : 'peek';
  if (state === 'peek' && reason === 'trigger-press') return 'pinned';
  if (state === 'pinned' && reason === 'trigger-hover') return 'pinned';
  return 'closed';
}

interface InfoTipProps {
  content: ReactNode;
  /** 触发元素，须渲染成原生 `<button>`。 */
  children: ReactElement;
  side?: 'top' | 'bottom' | 'left' | 'right';
  contentTestId?: string;
}

function InfoTip({ content, children, side = 'top', contentTestId }: InfoTipProps) {
  const [state, setState] = useState<InfoTipState>('closed');
  const contentId = useId();
  const open = state !== 'closed';
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, details) => {
        const next = nextInfoTipState(state, nextOpen, details.reason);
        if (!nextOpen && next !== 'closed') details.cancel();
        setState(next);
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={0}
        render={children}
        aria-haspopup={false}
        aria-describedby={open ? contentId : undefined}
        // 触发器常放在可点的卡片 / 行里，点它不该连带触发外层
        onClick={(event) => event.stopPropagation()}
        onFocus={(event) => {
          if (event.currentTarget.matches(':focus-visible')) {
            setState((current) => (current === 'closed' ? 'peek' : current));
          }
        }}
        onBlur={() => setState((current) => (current === 'peek' ? 'closed' : current))}
      />
      <PopoverContent
        id={contentId}
        role="tooltip"
        side={side}
        // 内容只供阅读，焦点始终留在触发器上
        initialFocus={false}
        finalFocus={false}
        className="bg-foreground text-background w-max max-w-[min(20rem,var(--available-width))] rounded-md px-3 py-1.5 text-left text-xs shadow-none ring-0"
        data-testid={contentTestId}
      >
        {content}
      </PopoverContent>
    </Popover>
  );
}

export {
  INFO_TIP_TONE_CLASS,
  InfoTip,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  nextInfoTipState,
};
