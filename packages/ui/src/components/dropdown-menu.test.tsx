import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
} from './dropdown-menu';

const count = (html: string) => html.split('role="group"').length - 1;

describe('DropdownMenuLabel', () => {
  test('没有外层分组时不抛错，自带一层分组', () => {
    const html = renderToStaticMarkup(
      <DropdownMenu>
        <DropdownMenuLabel>标题</DropdownMenuLabel>
      </DropdownMenu>
    );
    expect(html).toContain('data-slot="dropdown-menu-label"');
    expect(count(html)).toBe(1);
  });

  test('在 Group / RadioGroup 里直接归属外层分组', () => {
    for (const Group of [DropdownMenuGroup, DropdownMenuRadioGroup]) {
      const html = renderToStaticMarkup(
        <DropdownMenu>
          <Group>
            <DropdownMenuLabel>标题</DropdownMenuLabel>
          </Group>
        </DropdownMenu>
      );
      expect(count(html)).toBe(1);
    }
  });
});
