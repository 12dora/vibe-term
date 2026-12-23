// 文本类控件与下拉触发器：同一套尺寸、聚焦环、禁用样式。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { Checkbox } from './checkbox';
import { Input } from './input';
import { Select, SelectTrigger } from './select';
import { Switch } from './switch';
import { Textarea } from './textarea';

const noop = () => undefined;

describe('控件样式', () => {
  test('聚焦环与禁用样式一致', () => {
    const rendered = [
      <Input key="input" />,
      <Textarea key="textarea" />,
      <Checkbox key="checkbox" />,
      <Switch key="switch" />,
      <Select key="select">
        <SelectTrigger />
      </Select>,
    ].map((element) => renderToStaticMarkup(element));
    for (const html of rendered) {
      expect(html).toContain('focus-visible:ring-3');
      expect(html).toContain('focus-visible:ring-ring/50');
      expect(html).toContain('disabled:opacity-50');
      expect(html).toContain('data-disabled:opacity-50');
    }
  });

  test('输入框与下拉触发器：32px，触屏 40px', () => {
    expect(renderToStaticMarkup(<Input />)).toContain('pointer-coarse:h-10');
    const trigger = renderToStaticMarkup(
      <Select>
        <SelectTrigger />
      </Select>
    );
    expect(trigger).toContain('data-[size=default]:pointer-coarse:h-10');
    expect(trigger).not.toContain('pointer-coarse:after:');
  });

  test('sm 输入框不随触屏放大', () => {
    const html = renderToStaticMarkup(<Input size="sm" />);
    expect(html).toContain('h-7');
    expect(html).not.toContain('pointer-coarse:h-10');
    expect(html).not.toContain(' size=');
  });

  test('sm 下拉触发器只扩点击区', () => {
    const trigger = renderToStaticMarkup(
      <Select>
        <SelectTrigger size="sm" />
      </Select>
    );
    expect(trigger).toContain('pointer-coarse:after:-inset-y-[7px]');
  });

  test('Textarea 仍渲染原生 textarea 并带上受控值与属性', () => {
    const html = renderToStaticMarkup(
      <Textarea value="内容" rows={3} data-testid="note" onChange={noop} />
    );
    expect(html).toStartWith('<textarea');
    expect(html).toContain('data-slot="textarea"');
    expect(html).toContain('rows="3"');
    expect(html).toContain('data-testid="note"');
    expect(html).toContain('>内容</textarea>');
  });
});
