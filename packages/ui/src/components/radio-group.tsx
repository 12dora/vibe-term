import { Radio } from '@base-ui/react/radio';
import { RadioGroup as RadioGroupPrimitive } from '@base-ui/react/radio-group';
import * as React from 'react';

import { cn } from '../utils';
import { coarseHitAreaClassName, disabledClassName, focusClassName } from './control-styles';

export interface RadioGroupProps<T extends string>
  extends Omit<RadioGroupPrimitive.Props<T>, 'value' | 'defaultValue' | 'onValueChange'> {
  /** `null` 表示尚未选择。 */
  value: T | null;
  onValueChange: (value: T) => void;
}

function RadioGroup<T extends string>({ onValueChange, className, ...props }: RadioGroupProps<T>) {
  return (
    <RadioGroupPrimitive<T | null>
      data-slot="radio-group"
      className={cn('grid gap-2', className)}
      onValueChange={(next) => onValueChange(next as T)}
      {...props}
    />
  );
}

type RadioItemProps = Omit<
  Radio.Root.Props<string>,
  'children' | 'className' | 'render' | 'title'
> & {
  className?: string;
};

export interface RadioCardProps extends RadioItemProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  children?: React.ReactNode;
}

/** 整张卡片就是单选项：标题作名称，徽标与说明作描述。 */
function RadioCard(props: RadioCardProps) {
  const { title, description, icon, badge, className, children, ...rest } = props;
  const id = React.useId();
  const titleId = `${id}-title`;
  const badgeId = badge ? `${id}-badge` : undefined;
  const descriptionId = description ? `${id}-description` : undefined;
  return (
    <Radio.Root
      data-slot="radio-card"
      render={<div />}
      aria-labelledby={titleId}
      aria-describedby={[badgeId, descriptionId].filter(Boolean).join(' ') || undefined}
      className={cn(
        'group/radio flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-left text-sm transition-[background-color,border-color,box-shadow] duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none data-checked:border-primary data-checked:bg-primary/5',
        focusClassName,
        disabledClassName,
        className
      )}
      {...rest}
    >
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-input group-data-checked/radio:border-primary"
      >
        <span className="size-2 rounded-full bg-primary opacity-0 group-data-checked/radio:opacity-100" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-2 [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0">
          {icon}
          <span id={titleId} className="min-w-0 flex-1 font-medium">
            {title}
          </span>
          {badge ? <span id={badgeId}>{badge}</span> : null}
        </span>
        {description ? (
          <span id={descriptionId} className="text-xs text-muted-foreground">
            {description}
          </span>
        ) : null}
        {children}
      </span>
    </Radio.Root>
  );
}

export interface RadioPillProps extends RadioItemProps {
  children: React.ReactNode;
}

function RadioPill({ className, children, ...props }: RadioPillProps) {
  return (
    <Radio.Root
      data-slot="radio-pill"
      render={<div />}
      className={cn(
        'relative inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-border px-3 text-xs font-medium transition-[background-color,border-color,box-shadow] duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none data-checked:border-primary data-checked:bg-primary/5',
        coarseHitAreaClassName,
        focusClassName,
        disabledClassName,
        className
      )}
      {...props}
    >
      {children}
    </Radio.Root>
  );
}

export { RadioCard, RadioGroup, RadioPill };
