'use client';

import { Dialog as SheetPrimitive } from '@base-ui/react/dialog';
import type * as React from 'react';

import { XIcon } from 'lucide-react';
import { cn } from '../utils';
import { Button } from './button';
import { DialogBusyProvider, SCRIM_CLASS, guardBusyClose, useDialogBusy } from './dialog-shared';

function Sheet({
  busy = false,
  onOpenChange,
  ...props
}: SheetPrimitive.Root.Props & {
  /** 操作进行中：Escape、点外面与关闭按钮都不生效。 */
  busy?: boolean;
}) {
  return (
    <DialogBusyProvider value={busy}>
      <SheetPrimitive.Root
        data-slot="sheet"
        onOpenChange={guardBusyClose(busy, onOpenChange)}
        {...props}
      />
    </DialogBusyProvider>
  );
}

function SheetTrigger({ ...props }: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ disabled, ...props }: SheetPrimitive.Close.Props) {
  const busy = useDialogBusy();
  return <SheetPrimitive.Close data-slot="sheet-close" disabled={disabled || busy} {...props} />;
}

function SheetPortal({ ...props }: SheetPrimitive.Portal.Props) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({ className, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SheetPrimitive.Backdrop
      forceRender
      data-slot="sheet-overlay"
      className={cn(
        SCRIM_CLASS,
        'duration-(--vibeterm-motion-layout) data-ending-style:opacity-0 data-starting-style:opacity-0',
        className
      )}
      {...props}
    />
  );
}

const slideClasses =
  'data-[side=right]:data-closed:slide-out-to-right-10 data-[side=right]:data-open:slide-in-from-right-10 data-[side=left]:data-closed:slide-out-to-left-10 data-[side=left]:data-open:slide-in-from-left-10 data-[side=top]:data-closed:slide-out-to-top-10 data-[side=top]:data-open:slide-in-from-top-10 data-[side=bottom]:data-closed:slide-out-to-bottom-10 data-[side=bottom]:data-open:slide-in-from-bottom-10';

function SheetContent({
  className,
  children,
  side = 'right',
  showCloseButton = true,
  animation = 'slide',
  keepMounted = false,
  ...props
}: SheetPrimitive.Popup.Props & {
  side?: 'top' | 'right' | 'bottom' | 'left';
  showCloseButton?: boolean;
  animation?: 'slide' | 'fade' | 'bottom-up' | 'top-down';
  /**
   * 闭合时把内容留在 DOM 里，只是不显示。base-ui 会给 Popup 与 Backdrop 加 `hidden`
   * （preflight 的 `[hidden]{display:none!important}` 压得住 Popup 自己的 `flex`），
   * 模态遮罩 `InternalBackdrop` 与焦点陷阱本来就只在 `mounted` 时才生效，
   * 所以闭合态既不占布局也进不了 Tab / 无障碍树。
   * 只给移动端侧边栏用：那棵树一卸载，重开就要重新取设备、重新协商节点运行时。
   */
  keepMounted?: boolean;
}) {
  return (
    <SheetPortal keepMounted={keepMounted}>
      <SheetOverlay />
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          'bg-background data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 fixed z-overlay flex flex-col gap-4 bg-clip-padding text-sm shadow-lg transition duration-(--vibeterm-motion-layout) ease-out motion-reduce:animate-none motion-reduce:transition-none data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm',
          animation === 'slide' && slideClasses,
          animation === 'bottom-up' &&
            'data-open:slide-in-from-bottom-16 data-closed:slide-out-to-bottom-16',
          animation === 'top-down' &&
            'data-open:slide-in-from-top-16 data-closed:slide-out-to-top-16',
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetClose
            render={<Button variant="ghost" className="absolute top-3 right-3" size="icon-sm" />}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </SheetClose>
        )}
      </SheetPrimitive.Popup>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-header"
      className={cn('gap-0.5 p-4 flex flex-col', className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn('gap-2 p-4 mt-auto flex flex-col', className)}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn('text-foreground text-base font-medium', className)}
      {...props}
    />
  );
}

function SheetDescription({ className, ...props }: SheetPrimitive.Description.Props) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn('text-muted-foreground text-sm', className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
