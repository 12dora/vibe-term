// 一次性验证码输入：值的规范化与渲染结构。粘贴、键盘与焦点行为由 Base UI OTPField 提供。

import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { OtpInput } from './otp-input';

const noop = () => undefined;

function slotTags(html: string): string[] {
  return (html.match(/<input[^>]*>/g) ?? []).filter((tag) => !tag.includes('aria-hidden'));
}

describe('OtpInput 渲染', () => {
  test('渲染 length 个格子，testid 逐个编号，容器是 fieldset', () => {
    const html = renderToStaticMarkup(
      <OtpInput
        value="12"
        onChange={noop}
        aria-labelledby="otp-title"
        data-testid="security-totp-code"
      />
    );
    expect(html).toStartWith('<fieldset');
    expect(html).toContain('aria-labelledby="otp-title"');
    expect(html).toContain('data-testid="security-totp-code"');
    expect(slotTags(html)).toHaveLength(6);
    for (let i = 0; i < 6; i += 1) {
      expect(html).toContain(`data-testid="security-totp-code-${i}"`);
    }
    expect(html).not.toContain('data-testid="security-totp-code-6"');
  });

  test('每格都有名称，第一格也不例外', () => {
    const slots = slotTags(
      renderToStaticMarkup(
        <OtpInput
          value=""
          onChange={noop}
          aria-labelledby="otp-title"
          digitLabel={(index) => `第 ${index + 1} 位`}
        />
      )
    );
    slots.forEach((tag, index) => expect(tag).toContain(`aria-label="第 ${index + 1} 位"`));
  });

  test('数字键盘 + 一次性验证码自动填充 + 单一 Tab 停靠点', () => {
    const slots = slotTags(renderToStaticMarkup(<OtpInput value="12" onChange={noop} />));
    for (const tag of slots) expect(tag).toContain('inputMode="numeric"');
    expect(slots.filter((tag) => tag.includes('autoComplete="one-time-code"'))).toHaveLength(1);
    expect(slots.filter((tag) => tag.includes('tabindex="0"'))).toHaveLength(1);
    expect(slots[2]).toContain('tabindex="0"');
  });

  test('不加原生 pattern：没填满也能提交表单，由调用方给提示', () => {
    expect(renderToStaticMarkup(<OtpInput value="12" onChange={noop} />)).not.toContain('pattern=');
  });

  test('只保留数字并按长度截断', () => {
    const slots = slotTags(
      renderToStaticMarkup(<OtpInput value="1a 2-b3456789" onChange={noop} length={4} />)
    );
    expect(slots.map((tag) => / value="([^"]*)"/.exec(tag)?.[1])).toEqual(['1', '2', '3', '4']);
  });

  test('禁用时每一格都禁用', () => {
    const slots = slotTags(renderToStaticMarkup(<OtpInput value="" onChange={noop} disabled />));
    for (const tag of slots) expect(tag).toContain('disabled=""');
  });
});
