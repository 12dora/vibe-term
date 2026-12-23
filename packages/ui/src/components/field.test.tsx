// 表单字段外壳。说明与错误的 aria-describedby 由 Base UI 在挂载后登记，静态渲染看不到。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { FormField } from './field';
import { Input } from './input';

function inputTag(html: string): string {
  return /<input[^>]*>/.exec(html)?.[0] ?? '';
}

describe('FormField', () => {
  test('标题指向控件，无错误时显示说明', () => {
    const html = renderToStaticMarkup(
      <FormField id="host" label="主机" hint="填写域名">
        <Input />
      </FormField>
    );
    const target = /<label[^>]*for="([^"]+)"/.exec(html)?.[1];
    expect(target).toBeTruthy();
    expect(inputTag(html)).toContain(`id="${target}"`);
    expect(inputTag(html)).not.toContain(' aria-invalid=');
    expect(html).toContain('填写域名');
    expect(html).not.toContain('host-error');
  });

  test('出错时控件标记 aria-invalid，错误取代说明', () => {
    const html = renderToStaticMarkup(
      <FormField id="host" label="主机" hint="填写域名" error="不能为空" required>
        <Input />
      </FormField>
    );
    expect(inputTag(html)).toContain('aria-invalid="true"');
    expect(html).toContain('data-testid="host-error"');
    expect(html).toContain('不能为空');
    expect(html).not.toContain('填写域名');
    expect(html).toContain('>*</span>');
  });
});
