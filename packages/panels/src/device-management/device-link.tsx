// 概览里进入终端的链接：标题、「打开」与各个窗口共用。

import { cn } from '@vibeterm/ui';
import type { ComponentProps } from 'react';
import { Link } from 'react-router';
import type { DeviceLinkProps } from './use-device-launch';

const DISABLED_LINK = { role: 'link', 'aria-disabled': true } as const;

/** 禁用时没有 href：点击、中键与新标签页都不会离开本页，也不会发起连接。 */
export function DeviceLink({
  to,
  onClick,
  disabled,
  className,
  ...props
}: DeviceLinkProps & Omit<ComponentProps<'a'>, 'href' | 'onClick'>) {
  if (disabled) {
    return (
      <a
        {...DISABLED_LINK}
        {...props}
        className={cn(className, 'cursor-default hover:no-underline')}
      />
    );
  }
  return <Link to={to} onClick={onClick} className={className} {...props} />;
}
