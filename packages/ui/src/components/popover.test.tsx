import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { InfoTip, nextInfoTipState } from './popover';

describe('nextInfoTipState', () => {
  test('悬停打开、移开收起', () => {
    expect(nextInfoTipState('closed', true, 'trigger-hover')).toBe('peek');
    expect(nextInfoTipState('peek', false, 'trigger-hover')).toBe('closed');
  });

  test('点击钉住：已悬停打开时点一下是钉住而不是关掉', () => {
    expect(nextInfoTipState('closed', true, 'trigger-press')).toBe('pinned');
    expect(nextInfoTipState('peek', true, 'trigger-press')).toBe('pinned');
    expect(nextInfoTipState('peek', false, 'trigger-press')).toBe('pinned');
  });

  test('钉住后移开不收；再点、Escape、点外面才收', () => {
    expect(nextInfoTipState('pinned', false, 'trigger-hover')).toBe('pinned');
    for (const reason of ['trigger-press', 'escape-key', 'outside-press']) {
      expect(nextInfoTipState('pinned', false, reason)).toBe('closed');
    }
  });
});

describe('InfoTip', () => {
  test('触发元素保留自己的属性，闭合时不渲染内容', () => {
    const html = renderToStaticMarkup(
      <InfoTip content="说明">
        <button type="button" data-testid="tip-trigger" aria-label="更多">
          i
        </button>
      </InfoTip>
    );
    expect(html).toContain('data-testid="tip-trigger"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('说明');
  });
});
