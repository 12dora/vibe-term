// 弹窗外壳：忙碌时拒绝关闭、限高与内层滚动。无 DOM 测试环境，直接断言元素树与静态渲染。

import { describe, expect, mock, test } from 'bun:test';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { AlertDialog, AlertDialogCancel, AlertDialogContent } from './alert-dialog';
import { Dialog, DialogClose, DialogContent } from './dialog';
import { guardBusyClose } from './dialog-shared';
import { Sheet, SheetClose } from './sheet';

type Props = Record<string, unknown>;

function popupOf(portal: unknown): ReactElement<Props> {
  const children = (portal as ReactElement<Props>).props.children as ReactElement<Props>[];
  return children[1] as ReactElement<Props>;
}

describe('guardBusyClose', () => {
  const request = () => {
    const cancel = mock(() => undefined);
    return { cancel, details: { cancel, reason: 'escape-key' } as never };
  };

  test('忙碌时取消关闭请求，且不通知调用方', () => {
    const onOpenChange = mock(() => undefined);
    const { cancel, details } = request();
    guardBusyClose(true, onOpenChange)(false, details);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  test('不忙碌时关闭、忙碌时打开都照常放行', () => {
    const onOpenChange = mock(() => undefined);
    const { cancel, details } = request();
    guardBusyClose(false, onOpenChange)(false, details);
    guardBusyClose(true, onOpenChange)(true, details);
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe('busy 下的关闭按钮', () => {
  const families = [
    ['dialog', Dialog, DialogClose],
    ['sheet', Sheet, SheetClose],
    ['alert-dialog', AlertDialog, AlertDialogCancel],
  ] as const;

  for (const [name, Root, Close] of families) {
    test(`${name}：忙碌时禁用，内层弹窗不受外层影响`, () => {
      const render = (busy: boolean) =>
        renderToStaticMarkup(
          <Root open busy={busy}>
            <Close>关</Close>
          </Root>
        );
      expect(render(true)).toContain('disabled=""');
      expect(render(false)).not.toContain('disabled=""');
      expect(
        renderToStaticMarkup(
          <Dialog open busy>
            <Root open>
              <Close>关</Close>
            </Root>
          </Dialog>
        )
      ).not.toContain('disabled=""');
    });
  }
});

describe('限高与滚动', () => {
  test('DialogContent 默认限高，滚动在内层，关闭按钮在滚动区之外', () => {
    const popup = popupOf(DialogContent({ children: 'x' } as never));
    expect(popup.props.className).toContain('max-h-[calc(100dvh-2rem)]');
    const [scroller, close] = popup.props.children as ReactElement<Props>[];
    expect(scroller?.props.className).toContain('overflow-y-auto');
    expect(scroller?.props.children).toBe('x');
    expect(close?.type).toBe(DialogClose);
  });

  test('AlertDialogContent 默认限高并可滚动', () => {
    const { className } = popupOf(AlertDialogContent({ children: 'x' } as never)).props;
    expect(className).toContain('max-h-[calc(100dvh-2rem)]');
    expect(className).toContain('overflow-y-auto');
  });
});
