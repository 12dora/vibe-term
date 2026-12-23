import { OTPField } from '@base-ui/react/otp-field';
import type * as React from 'react';

import { cn } from '../utils';
import { controlStateClassName } from './control-styles';

const DEFAULT_LENGTH = 6;

/** 只保留数字：空格、连字符等分隔符直接丢掉。 */
const digitsOnly = (value: string) => value.replace(/\D/g, '');

export interface OtpInputProps
  extends Omit<React.ComponentProps<'fieldset'>, 'onChange' | 'children' | 'defaultValue'> {
  value: string;
  onChange: (value: string) => void;
  length?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  /** 每一格的 `aria-label`；不给则退化为 `1 / 6` 这样的纯数字标签。 */
  digitLabel?: (index: number, length: number) => string;
  inputClassName?: string;
  'data-testid'?: string;
}

/**
 * 一次性验证码输入：`length` 个单字符格子，值对外始终是一串纯数字。
 * 粘贴、自动填充、键盘导航与单一 Tab 停靠点由 Base UI 的 OTPField 提供。
 */
function OtpInput({
  value,
  onChange,
  length = DEFAULT_LENGTH,
  disabled,
  autoFocus,
  digitLabel,
  className,
  inputClassName,
  id,
  'aria-labelledby': labelledBy,
  'aria-describedby': describedBy,
  'data-testid': testId,
  ...props
}: OtpInputProps) {
  return (
    <OTPField.Root
      id={id}
      length={length}
      value={value}
      onValueChange={(next) => onChange(next)}
      disabled={disabled}
      // 不用内置的 numeric 校验：它给隐藏 input 加 pattern，没填满时浏览器会直接拦下表单提交，
      // 调用方就没机会给出自己的提示。
      validationType="none"
      normalizeValue={digitsOnly}
      inputMode="numeric"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      data-slot="otp-input"
      className={cn('flex min-w-0 items-center gap-1.5', className)}
      // fieldset 而不是 div：读屏能把 aria-labelledby 的标题当成整组的名字念出来。
      render={<fieldset data-testid={testId} {...props} />}
    >
      {Array.from({ length }, (_, index) => {
        const label = digitLabel ? digitLabel(index, length) : `${index + 1} / ${length}`;
        return (
          <OTPField.Input
            // biome-ignore lint/suspicious/noArrayIndexKey: 格子数固定、永不重排，下标就是身份
            key={index}
            aria-label={label}
            // Base UI 忽略第一格的 aria-label，经 render 元素补上。
            render={index === 0 ? <input aria-label={label} /> : undefined}
            autoFocus={autoFocus && index === 0}
            data-testid={testId ? `${testId}-${index}` : undefined}
            className={cn(
              'dark:bg-input/30 border-input h-10 w-9 rounded-lg border bg-transparent text-center font-mono text-base tabular-nums transition-colors duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none',
              controlStateClassName,
              inputClassName
            )}
          />
        );
      })}
    </OTPField.Root>
  );
}

export { OtpInput };
