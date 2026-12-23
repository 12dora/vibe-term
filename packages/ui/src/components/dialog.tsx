'use client';

import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import type * as React from 'react';

import { XIcon } from 'lucide-react';
import { cn } from '../utils';
import { Button } from './button';
import { DialogBusyProvider, SCRIM_CLASS, guardBusyClose, useDialogBusy } from './dialog-shared';

function Dialog({
  busy = false,
  onOpenChange,
  ...props
}: DialogPrimitive.Root.Props & {
  /** 操作进行中：Escape、点外面与关闭按钮都不生效。 */
  busy?: boolean;
}) {
  return (
    <DialogBusyProvider value={busy}>
      <DialogPrimitive.Root
        data-slot="dialog"
        onOpenChange={guardBusyClose(busy, onOpenChange)}
        {...props}
      />
    </DialogBusyProvider>
  );
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ disabled, ...props }: DialogPrimitive.Close.Props) {
  const busy = useDialogBusy();
  return <DialogPrimitive.Close data-slot="dialog-close" disabled={disabled || busy} {...props} />;
}

function DialogOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      forceRender
      data-slot="dialog-overlay"
      className={cn(SCRIM_CLASS, 'isolate duration-(--vibeterm-motion-standard)', className)}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean;
}) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          'bg-background data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 ring-foreground/10 grid max-h-[calc(100dvh-2rem)] max-w-[calc(100%-2rem)] gap-4 rounded-xl text-sm ring-1 duration-(--vibeterm-motion-standard) ease-out motion-reduce:animate-none sm:max-w-sm fixed top-1/2 left-1/2 z-overlay w-full -translate-x-1/2 -translate-y-1/2 outline-none',
          className
        )}
        {...props}
      >
        {/* 滚动放在内层，关闭按钮才不会跟着滚走；内层继承调用方在 Popup 上定的布局与限高，
            自带滚动区的弹窗（flex-col / grid-rows）照旧由自己的滚动区消化高度。 */}
        <div
          data-slot="dialog-scroll"
          className="max-h-[inherit] min-w-0 overflow-y-auto overscroll-contain rounded-[inherit] p-4 grid-cols-[minmax(0,1fr)] [display:inherit] [flex-direction:inherit] [gap:inherit] [grid-template-rows:inherit]"
        >
          {children}
        </div>
        {showCloseButton && (
          <DialogClose
            render={<Button variant="ghost" className="absolute top-2 right-2" size="icon-sm" />}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogClose>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="dialog-header" className={cn('gap-2 flex flex-col', className)} {...props} />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        'bg-muted/50 -mx-4 -mb-4 rounded-b-xl border-t p-4 flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end',
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && <DialogClose render={<Button variant="outline" />}>Close</DialogClose>}
    </div>
  );
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-base leading-none font-medium', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        'text-muted-foreground *:[a]:hover:text-foreground text-sm *:[a]:underline *:[a]:underline-offset-3',
        className
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
