import { Radio } from '@base-ui/react/radio';
import type * as React from 'react';

import { cn } from '../utils';
import { coarseHitAreaClassName, disabledClassName, focusClassName } from './control-styles';
import { RadioGroup, type RadioGroupProps } from './radio-group';

export interface SegmentedControlItem<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  /** 只有图标或缩写时给出完整名称。 */
  ariaLabel?: string;
  testId?: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string>
  extends Omit<RadioGroupProps<T>, 'value' | 'children' | 'className'> {
  value: T;
  items: SegmentedControlItem<T>[];
  size?: 'default' | 'sm';
  className?: string;
}

/** 恒有一项选中的单选条：语义与键盘行为是单选组（一个 Tab 停靠点，方向键切换）。 */
function SegmentedControl<T extends string>({
  items,
  size = 'default',
  className,
  ...props
}: SegmentedControlProps<T>) {
  return (
    <RadioGroup<T>
      data-slot="segmented-control"
      data-size={size}
      className={cn(
        'inline-flex w-fit items-stretch gap-0.5 rounded-lg bg-muted p-0.5 text-muted-foreground',
        size === 'default' ? 'h-8 pointer-coarse:h-10' : 'h-7',
        className
      )}
      {...props}
    >
      {items.map((item) => (
        <Radio.Root
          key={item.value}
          value={item.value}
          disabled={item.disabled}
          aria-label={item.ariaLabel}
          data-testid={item.testId}
          data-slot="segmented-control-item"
          render={<div />}
          className={cn(
            "relative inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent px-2 text-sm font-medium text-foreground/60 transition-[color,background-color,border-color,box-shadow] duration-(--vibeterm-motion-fast) ease-out select-none motion-reduce:transition-none hover:text-foreground data-checked:bg-background data-checked:text-foreground data-checked:shadow-sm dark:text-muted-foreground dark:hover:text-foreground dark:data-checked:border-input dark:data-checked:bg-input/30 dark:data-checked:text-foreground [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
            size === 'sm' && `text-xs ${coarseHitAreaClassName}`,
            focusClassName,
            disabledClassName
          )}
        >
          {item.icon}
          {item.label}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}

export { SegmentedControl };
