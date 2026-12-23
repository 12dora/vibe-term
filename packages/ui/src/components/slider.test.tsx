// 单值滑块：名称、范围与禁用态落在内部的 range input 上。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { Slider } from './slider';

const noop = () => undefined;

function rangeTag(html: string): string {
  return /<input[^>]*type="range"[^>]*>/.exec(html)?.[0] ?? '';
}

describe('Slider', () => {
  test('range input 带名称、范围与读屏文本', () => {
    const html = renderToStaticMarkup(
      <Slider
        value={30}
        min={10}
        max={90}
        step={5}
        onValueChange={noop}
        aria-label="进度"
        aria-valuetext="00:30"
        data-testid="seek"
      />
    );
    expect(html).toContain('data-testid="seek"');
    const input = rangeTag(html);
    expect(input).toContain('aria-label="进度"');
    expect(input).toContain('aria-valuetext="00:30"');
    expect(input).toContain('min="10"');
    expect(input).toContain('max="90"');
    expect(input).toContain('step="5"');
    expect(input).toContain('value="30"');
  });

  test('禁用', () => {
    const html = renderToStaticMarkup(
      <Slider value={0} onValueChange={noop} aria-label="进度" disabled />
    );
    expect(rangeTag(html)).toContain('disabled=""');
  });
});
