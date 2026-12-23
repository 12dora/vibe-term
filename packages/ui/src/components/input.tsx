import { Input as InputPrimitive } from '@base-ui/react/input';
import type * as React from 'react';

import { cn } from '../utils';
import { controlStateClassName } from './control-styles';

export interface InputProps extends Omit<React.ComponentProps<'input'>, 'size'> {
  /** `sm`：工具栏与列表行内的紧凑输入框，触屏上不放大。 */
  size?: 'sm' | 'default';
}

const SIZE_CLASS = {
  default: 'h-8 pointer-coarse:h-10 rounded-lg px-2.5 py-1 md:text-sm',
  sm: 'h-7 rounded-md px-2 py-0 md:text-xs',
} as const;

function Input({ className, type, size = 'default', ...props }: InputProps) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        'dark:bg-input/30 border-input border bg-transparent text-base transition-colors duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none file:h-6 file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground w-full min-w-0 file:inline-flex file:border-0 file:bg-transparent',
        SIZE_CLASS[size],
        controlStateClassName,
        className
      )}
      {...props}
    />
  );
}

export { Input };
