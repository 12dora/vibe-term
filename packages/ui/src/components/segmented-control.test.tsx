// 分段控件是一个单选组：一个 Tab 停靠点、恒有一项选中。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { SegmentedControl } from './segmented-control';

const items = [
  { value: 'list', label: '列表', testId: 'view-list' },
  { value: 'grid', label: '网格', ariaLabel: '网格视图', testId: 'view-grid', disabled: true },
];

function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  expect(at).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

describe('SegmentedControl', () => {
  test('渲染为单选组，选中项带 aria-checked', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl
        value="list"
        onValueChange={() => undefined}
        items={items}
        aria-label="视图"
        data-testid="view"
      />
    );
    const root = tagOf(html, 'view');
    expect(root).toContain('role="radiogroup"');
    expect(root).toContain('aria-label="视图"');
    expect(root).toContain('data-slot="segmented-control"');
    expect(root).toContain('pointer-coarse:h-10');
    expect(tagOf(html, 'view-list')).toContain('aria-checked="true"');
    const grid = tagOf(html, 'view-grid');
    expect(grid).toContain('aria-checked="false"');
    expect(grid).toContain('aria-label="网格视图"');
    expect(grid).toContain(' data-disabled=""');
  });

  test('sm 尺寸只扩点击区', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl value="list" onValueChange={() => undefined} items={items} size="sm" />
    );
    expect(html).toContain('pointer-coarse:after:-inset-y-[7px]');
    expect(html).not.toContain('pointer-coarse:h-10');
  });
});
