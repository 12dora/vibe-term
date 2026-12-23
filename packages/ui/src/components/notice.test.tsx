// 提示条：档位决定颜色与图标，只有错误是 alert。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { Notice } from './notice';

describe('Notice', () => {
  test('仅 error 带 role=alert', () => {
    for (const tone of ['info', 'success', 'warning', 'error'] as const) {
      const html = renderToStaticMarkup(
        <Notice tone={tone} testId="tip">
          内容
        </Notice>
      );
      expect(html).toContain('data-testid="tip"');
      expect(html.includes('role="alert"')).toBe(tone === 'error');
    }
  });

  test('成功与警告用状态色 token', () => {
    expect(renderToStaticMarkup(<Notice tone="success">好</Notice>)).toContain('text-success');
    expect(renderToStaticMarkup(<Notice tone="warning">慎</Notice>)).toContain('text-warning');
  });

  test('spinner 替换图标，action 单独成块', () => {
    const html = renderToStaticMarkup(
      <Notice tone="info" spinner action={<span>重试</span>}>
        连接中
      </Notice>
    );
    expect(html).toContain('animate-spin');
    expect(html).not.toContain('lucide-info');
    expect(html).toContain('重试');
  });
});
