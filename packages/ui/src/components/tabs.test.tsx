// 标签条方向样式挂在 Base UI 的 data-orientation 上；默认药丸条只设最小高度。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { Tabs, TabsList, TabsTrigger, tabsListVariants } from './tabs';

describe('Tabs', () => {
  test('根节点带 data-orientation，纵横排布跟随它', () => {
    const html = renderToStaticMarkup(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
      </Tabs>
    );
    expect(html).toContain('data-orientation="horizontal"');
    expect(html).toContain('data-horizontal:flex-col');
  });

  test('line 变体高度随内容', () => {
    expect(tabsListVariants()).toContain('group-data-horizontal/tabs:min-h-8');
    expect(tabsListVariants({ variant: 'line' })).not.toContain('min-h-8');
  });
});
