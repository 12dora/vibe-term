import { Field as FieldPrimitive } from '@base-ui/react/field';
import type * as React from 'react';

import { cn } from '../utils';

export interface FormFieldProps {
  label: React.ReactNode;
  /** 出错时让位给错误文案。 */
  hint?: React.ReactNode;
  error?: React.ReactNode;
  required?: boolean;
  /** 错误文案的 testid 为 `${id}-error`。 */
  id?: string;
  className?: string;
  /** 一个 @vibeterm/ui 表单控件；标题、说明、错误由 Base UI Field 自动关联到它。 */
  children: React.ReactNode;
}

function FormField({ label, hint, error, required, id, className, children }: FormFieldProps) {
  const invalid = Boolean(error);
  return (
    <FieldPrimitive.Root
      data-slot="field"
      invalid={invalid}
      className={cn('flex flex-col gap-2', className)}
    >
      <FieldPrimitive.Label data-slot="field-label" className="text-sm font-medium">
        {label}
        {required ? <span className="ml-0.5 text-destructive">*</span> : null}
      </FieldPrimitive.Label>
      {children}
      {hint && !invalid ? (
        <FieldPrimitive.Description
          data-slot="field-hint"
          className="text-xs text-muted-foreground"
        >
          {hint}
        </FieldPrimitive.Description>
      ) : null}
      {invalid ? (
        <FieldPrimitive.Error
          match
          render={<p />}
          data-slot="field-error"
          data-testid={id ? `${id}-error` : undefined}
          className="text-xs text-destructive"
        >
          {error}
        </FieldPrimitive.Error>
      ) : null}
    </FieldPrimitive.Root>
  );
}

export { FormField };
