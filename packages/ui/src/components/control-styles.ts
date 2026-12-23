// 表单控件共用的聚焦环、校验失败与禁用样式：所有控件从这里取，外观只在此处调整。

export const focusClassName =
  'outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50';

export const invalidClassName =
  'aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40';

/** `disabled:` 对应原生控件，`data-disabled:` 对应 Base UI 渲染的非原生控件。 */
export const disabledClassName =
  'disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50';

export const controlStateClassName = `${focusClassName} ${invalidClassName} ${disabledClassName}`;

/** 紧凑控件在触屏上保持绘制尺寸，只用伪元素把上下点击区扩到约 40px。 */
export const coarseHitAreaClassName =
  'pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[7px]';
