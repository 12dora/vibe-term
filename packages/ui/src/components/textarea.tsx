import { Input as InputPrimitive } from '@base-ui/react/input';
import type * as React from 'react';

import { cn } from '../utils';
import { controlStateClassName } from './control-styles';

/** 经 Base UI 的 Field 控件渲染，放进 FormField 时标题、说明与错误能关联到它。 */
function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <InputPrimitive
      render={<textarea />}
      data-slot="textarea"
      className={cn(
        'border-input dark:bg-input/30 rounded-lg border bg-transparent px-2.5 py-2 text-base transition-colors duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none md:text-sm placeholder:text-muted-foreground flex field-sizing-content min-h-16 w-full',
        controlStateClassName,
        className
      )}
      // InputPrimitive 的类型按 input 声明，实际元素是上面的 textarea。
      {...(props as object)}
    />
  );
}

export { Textarea };
