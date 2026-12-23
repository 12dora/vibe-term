// ConfirmDialog 骨架：关闭态可渲染；扩展槽（extra / input / hideCancel / actions）不改变默认 API。

import { describe, expect, mock, test } from 'bun:test';
import { Children, type ReactElement, type ReactNode, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AlertDialog, AlertDialogCancel } from './alert-dialog';
import { ConfirmDialog, type ConfirmDialogProps } from './confirm-dialog';

function render(extra?: {
  extra?: ReactNode;
  input?: { label: string; value: string; onChange: (value: string) => void; testId?: string };
  hideCancel?: boolean;
  actions?: Array<{ label: string; onClick: () => void; testId?: string }>;
}): string {
  return renderToStaticMarkup(
    <ConfirmDialog
      open={false}
      title="标题"
      cancelLabel="取消"
      confirmLabel="确认"
      onConfirm={() => undefined}
      extra={extra?.extra}
      input={extra?.input}
      hideCancel={extra?.hideCancel}
      actions={extra?.actions}
    >
      正文
    </ConfirmDialog>
  );
}

describe('ConfirmDialog', () => {
  test('关闭态可渲染，不抛错', () => {
    expect(() => render()).not.toThrow();
  });

  test('带 extra / input / hideCancel / actions 同样可渲染', () => {
    expect(() =>
      render({
        extra: <p data-testid="confirm-extra">清单</p>,
        input: { label: '原因', value: '', onChange: () => undefined, testId: 'confirm-reason' },
        hideCancel: true,
      })
    ).not.toThrow();
    expect(() =>
      render({
        actions: [{ label: '再查一次', onClick: () => undefined, testId: 'confirm-recheck' }],
      })
    ).not.toThrow();
  });
});

type Props = Record<string, unknown> & { children?: ReactNode };

/** 在元素树里找第一个指定类型的节点；无 hook 的中间组件就地展开。 */
function find(node: ReactNode, type: unknown): ReactElement<Props> | null {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Props>(child)) continue;
    if (child.type === type) return child;
    const { name } = child.type as { name?: string };
    const inner = name?.startsWith('ConfirmDialogDefault')
      ? (child.type as (props: Props) => ReactNode)(child.props)
      : child.props.children;
    const hit = find(inner, type);
    if (hit) return hit;
  }
  return null;
}

describe('ConfirmDialog 的关闭', () => {
  function pressCancel(overrides: Partial<ConfirmDialogProps>) {
    const tree = ConfirmDialog({
      open: true,
      title: '标题',
      children: '正文',
      cancelLabel: '取消',
      confirmLabel: '确认',
      onConfirm: () => undefined,
      ...overrides,
    });
    // 与 Base UI 的 Close 一致：先跑按钮自己的 onClick，再发关闭请求
    (find(tree, AlertDialogCancel)?.props.onClick as (() => void) | undefined)?.();
    (find(tree, AlertDialog)?.props.onOpenChange as (open: boolean) => void)(false);
  }

  test('没传 onOpenChange：点取消只回调一次 onCancel', () => {
    const onCancel = mock(() => undefined);
    pressCancel({ onCancel });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  test('传了 onOpenChange：两个回调各一次', () => {
    const onCancel = mock(() => undefined);
    const onOpenChange = mock(() => undefined);
    pressCancel({ onCancel, onOpenChange });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
  });

  test('confirmPending 时弹窗进入忙碌态', () => {
    const tree = ConfirmDialog({
      open: true,
      title: '标题',
      children: '正文',
      cancelLabel: '取消',
      confirmLabel: '确认',
      onConfirm: () => undefined,
      confirmPending: true,
    });
    expect(find(tree, AlertDialog)?.props.busy).toBe(true);
  });
});
