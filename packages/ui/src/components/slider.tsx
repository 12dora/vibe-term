import { Slider as SliderPrimitive } from '@base-ui/react/slider';
import type * as React from 'react';

import { cn } from '../utils';

export interface SliderProps
  extends Omit<
    React.ComponentProps<'div'>,
    'children' | 'className' | 'defaultValue' | 'onChange' | 'aria-label' | 'aria-valuetext'
  > {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  className?: string;
  onValueChange: (value: number) => void;
  /** 松手或键盘调整结束时回调一次。 */
  onValueCommitted?: (value: number) => void;
  'aria-label': string;
  /** 数值本身读不出含义时（时间点、百分比）给出读屏文本。 */
  'aria-valuetext'?: string;
}

function Slider({
  value,
  min,
  max,
  step,
  disabled,
  className,
  onValueChange,
  onValueCommitted,
  'aria-label': ariaLabel,
  'aria-valuetext': valueText,
  ...props
}: SliderProps) {
  return (
    <SliderPrimitive.Root<number>
      data-slot="slider"
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      thumbAlignment="edge"
      onValueChange={(next) => onValueChange(next)}
      onValueCommitted={(next) => onValueCommitted?.(next)}
      className={cn('w-full data-disabled:pointer-events-none data-disabled:opacity-50', className)}
      {...props}
    >
      <SliderPrimitive.Control className="flex h-8 w-full cursor-pointer touch-none items-center select-none pointer-coarse:h-10">
        <SliderPrimitive.Track className="h-1.5 w-full rounded-full bg-muted">
          <SliderPrimitive.Indicator className="rounded-full bg-primary" />
          <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            getAriaValueText={valueText === undefined ? undefined : () => valueText}
            // 获得焦点的是滑块内部的 range input，聚焦环经 has-[] 画在滑块上。
            className="size-4 rounded-full border border-primary bg-background shadow-sm outline-none has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50"
          />
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export { Slider };
