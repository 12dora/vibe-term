import { Input as InputPrimitive } from '@base-ui/react/input';
import type * as React from 'react';

import { cn } from '../utils';
import { controlStateClassName } from './control-styles';

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        'dark:bg-input/30 border-input h-8 pointer-coarse:h-10 rounded-lg border bg-transparent px-2.5 py-1 text-base transition-colors duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none file:h-6 file:text-sm file:font-medium md:text-sm file:text-foreground placeholder:text-muted-foreground w-full min-w-0 file:inline-flex file:border-0 file:bg-transparent',
        controlStateClassName,
        className
      )}
      {...props}
    />
  );
}

export { Input };
