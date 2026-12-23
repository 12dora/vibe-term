// 按钮的尺寸与触屏点击区；紧凑尺寸不能盖掉调用方的绝对定位。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { Button, buttonVariants } from './button';

const classesOf = (value: string) => value.split(' ');

describe('Button 尺寸', () => {
  test('默认与图标按钮触屏放大到 40px，lg 到 44px', () => {
    expect(classesOf(buttonVariants())).toContain('pointer-coarse:h-10');
    expect(classesOf(buttonVariants({ size: 'icon' }))).toContain('pointer-coarse:size-10');
    expect(classesOf(buttonVariants({ size: 'lg' }))).toContain('pointer-coarse:h-11');
  });

  test('紧凑尺寸绘制尺寸不变，只扩伪元素点击区', () => {
    for (const size of ['xs', 'sm', 'icon-xs', 'icon-sm'] as const) {
      const classes = classesOf(buttonVariants({ size }));
      expect(classes).toContain('relative');
      expect(classes).toContain('pointer-coarse:after:absolute');
      expect(classes.some((name) => /^pointer-coarse:(h|size)-/.test(name))).toBe(false);
    }
    expect(classesOf(buttonVariants({ size: 'icon-sm' }))).toContain(
      'pointer-coarse:after:-inset-x-[5px]'
    );
    expect(classesOf(buttonVariants({ size: 'sm' }))).toContain('pointer-coarse:after:inset-x-0');
  });

  test('调用方的 absolute 胜过紧凑尺寸自带的 relative', () => {
    const html = renderToStaticMarkup(
      <Button size="icon-sm" className="absolute right-1">
        x
      </Button>
    );
    expect(html).toMatch(/class="[^"]*\babsolute right-1\b/);
    expect(html).not.toMatch(/class="[^"]*(?<![:\w-])relative(?![\w-])/);
  });

  test('主按钮有悬停样式，聚焦环与禁用样式统一', () => {
    for (const variant of ['default', 'destructive', 'outline'] as const) {
      const classes = classesOf(buttonVariants({ variant }));
      expect(classes).toContain('focus-visible:ring-3');
      expect(classes).toContain('focus-visible:ring-ring/50');
      expect(classes).toContain('disabled:opacity-50');
      expect(classes).toContain('data-disabled:opacity-50');
    }
    expect(classesOf(buttonVariants())).toContain('hover:bg-primary/80');
  });
});
