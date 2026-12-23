// 单选组、单选卡片与单选药丸的语义结构。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { RadioCard, RadioGroup, RadioPill } from './radio-group';

const noop = () => undefined;

function radioTags(html: string): string[] {
  return html.match(/<div[^>]*role="radio"[^>]*>/g) ?? [];
}

describe('RadioGroup', () => {
  test('整张卡片是单选项：rest 属性落在 role=radio 上', () => {
    const html = renderToStaticMarkup(
      <RadioGroup value="b" onValueChange={noop} aria-label="方式">
        <RadioCard value="a" title="甲" data-testid="card-a" />
        <RadioCard value="b" title="乙" description="说明" badge="推荐" data-testid="card-b">
          附加内容
        </RadioCard>
      </RadioGroup>
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="方式"');
    const [a, b] = radioTags(html);
    expect(a).toContain('data-testid="card-a"');
    expect(a).toContain('aria-checked="false"');
    expect(b).toContain('data-testid="card-b"');
    expect(b).toContain('aria-checked="true"');
    expect(b).toContain(' data-checked=""');
    const described = /aria-describedby="([^"]+)"/.exec(b)?.[1].split(' ') ?? [];
    expect(described).toHaveLength(2);
    for (const id of described) expect(html).toContain(`id="${id}"`);
    const labelled = /aria-labelledby="([^"]+)"/.exec(b)?.[1];
    expect(html).toContain(`id="${labelled}"`);
    expect(html).toContain('附加内容');
  });

  test('整组禁用传到每一项', () => {
    const html = renderToStaticMarkup(
      <RadioGroup value={null} onValueChange={noop} disabled>
        <RadioPill value="a">甲</RadioPill>
        <RadioPill value="b">乙</RadioPill>
      </RadioGroup>
    );
    const tags = radioTags(html);
    expect(tags).toHaveLength(2);
    for (const tag of tags) {
      expect(tag).toContain(' data-disabled=""');
      expect(tag).toContain('aria-checked="false"');
    }
  });

  test('默认网格排布，className 可改写', () => {
    const html = renderToStaticMarkup(
      <RadioGroup value="a" onValueChange={noop} className="flex gap-1">
        <RadioPill value="a">甲</RadioPill>
      </RadioGroup>
    );
    expect(html).toContain('class="flex gap-1"');
  });
});
