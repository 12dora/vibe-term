// 长选项文字在弹层内换行，不把弹层撑出视口。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { Select, SelectItem } from './select';

describe('SelectItem', () => {
  test('文字可收缩换行', () => {
    const html = renderToStaticMarkup(
      <Select>
        <SelectItem value="a">很长的选项文字</SelectItem>
      </Select>
    );
    expect(html).toContain('min-w-0 flex-1 gap-2 whitespace-normal wrap-anywhere');
    expect(html).not.toContain('whitespace-nowrap');
  });
});
