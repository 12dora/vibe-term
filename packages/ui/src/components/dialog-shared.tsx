// Dialog / AlertDialog / Sheet 共用的两件事：忙碌时拒绝关闭、统一的遮罩外观。

import type { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { createContext, useContext } from 'react';

type OpenChangeHandler = NonNullable<DialogPrimitive.Root.Props['onOpenChange']>;

const DialogBusyContext = createContext(false);

/** 每个 Root 都各自提供一份，外层忙碌不会传染给嵌套在里面的弹层。 */
export const DialogBusyProvider = DialogBusyContext.Provider;

export function useDialogBusy(): boolean {
  return useContext(DialogBusyContext);
}

/** 忙碌时取消用户的关闭请求（Escape / 点外面 / 关闭按钮），调用方的 `onOpenChange` 收不到它。 */
export function guardBusyClose(
  busy: boolean,
  onOpenChange: OpenChangeHandler | undefined
): OpenChangeHandler {
  return (open, details) => {
    if (busy && !open && details.reason !== 'imperative-action') {
      details.cancel();
      return;
    }
    onOpenChange?.(open, details);
  };
}

/** 配合 Backdrop 的 `forceRender`：Base UI 默认不画嵌套弹窗的遮罩，底层弹窗就仍能点到。 */
export const SCRIM_CLASS =
  'data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 bg-scrim ease-out motion-reduce:animate-none supports-backdrop-filter:backdrop-blur-sm fixed inset-0 z-overlay';
