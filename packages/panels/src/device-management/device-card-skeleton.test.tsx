// 设备列表的容器类与加载占位：单列全宽行布局，骨架与真实列表共用 DEVICE_GRID_CLASS。

import { describe, expect, test } from 'bun:test';
import { I18N_RESOURCES } from '@vibeterm/shared';
import i18next from 'i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { DEVICE_GRID_CLASS, DeviceCardSkeleton } from './device-card-skeleton';

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
}

/** 含 `marker` 的那个元素的整段开标签 */
function tagOf(html: string, marker: string): string {
  const index = html.indexOf(marker);
  expect(index).toBeGreaterThanOrEqual(0);
  return html.slice(html.lastIndexOf('<', index), html.indexOf('>', index));
}

describe('DEVICE_GRID_CLASS', () => {
  test('单列纵向堆叠，不再使用多列 auto-fill / auto-fit 网格', () => {
    expect(DEVICE_GRID_CLASS).toContain('flex');
    expect(DEVICE_GRID_CLASS).toContain('flex-col');
    expect(DEVICE_GRID_CLASS).not.toContain('auto-fill');
    expect(DEVICE_GRID_CLASS).not.toContain('auto-fit');
  });
});

describe('DeviceCardSkeleton', () => {
  test('骨架使用与真实列表一致的容器类名与虚线行样式', () => {
    const html = render(<DeviceCardSkeleton />);
    const container = tagOf(html, 'data-testid="devices-loading"');
    expect(container).toContain(DEVICE_GRID_CLASS);
    expect(html).toContain('border-dashed');
    expect(html).toContain('加载中');
  });

  test('count 决定占位行数量，至少一行', () => {
    const count = (html: string) => html.split('aria-hidden="true"').length - 1;
    expect(count(render(<DeviceCardSkeleton />))).toBe(1);
    expect(count(render(<DeviceCardSkeleton count={3} />))).toBe(3);
    expect(count(render(<DeviceCardSkeleton count={0} />))).toBe(1);
  });
});
