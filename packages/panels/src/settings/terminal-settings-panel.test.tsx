import { beforeEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18N_RESOURCES } from '@vibeterm/shared';
import { createAppRuntime } from '@vibeterm/stores';
import { RuntimeProvider } from '@vibeterm/stores/react';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import i18next from 'i18next';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { TerminalSettingsPanel } from './terminal-settings-panel';

installWindowStorage();

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

let runtimeSeq = 0;

function render(node: ReactElement): string {
  const runtime = createAppRuntime({
    nodeId: 'self',
    storagePrefix: `terminal-settings-panel-${runtimeSeq++}:`,
  });
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={new QueryClient()}>
        <RuntimeProvider runtime={runtime}>{node}</RuntimeProvider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}

/** 带指定 testid 的单选卡开标签。 */
function radioTag(html: string, testId: string): string {
  return html.match(new RegExp(`<div[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
}

describe('TerminalSettingsPanel copy mode', () => {
  beforeEach(() => {
    runtimeSeq += 1;
  });

  test('渲染复制方式选项，默认选中按钮复制', () => {
    const html = render(<TerminalSettingsPanel showPreview={false} showShortcuts={false} />);
    expect(html).toContain('data-testid="copy-mode-option-auto"');
    expect(html).toContain('data-testid="copy-mode-option-button"');
    const button = radioTag(html, 'copy-mode-option-button');
    expect(button).toContain('role="radio"');
    expect(button).toContain('aria-checked="true"');
    expect(radioTag(html, 'copy-mode-option-auto')).toContain('aria-checked="false"');
  });

  test('复制方式两项横排等宽，键盘行为仍竖排', () => {
    const html = render(<TerminalSettingsPanel showPreview={false} showShortcuts={false} />);
    expect(html).toContain('点击按钮后复制');
    expect(html).toContain('选中后自动复制');
    const copyList = html.match(/<div[^>]*data-testid="copy-mode-option-list"[^>]*>/)?.[0] ?? '';
    expect(copyList).toContain('data-layout="row"');
    expect(copyList).toContain('flex-row');
    expect(copyList).toContain('flex-wrap');
    const copyButton = radioTag(html, 'copy-mode-option-button');
    expect(copyButton).toContain('min-w-[11rem]');
    expect(copyButton).toContain('flex-1');
    const keyboardList =
      html.match(/<div[^>]*data-testid="keyboard-behavior-option-list"[^>]*>/)?.[0] ?? '';
    expect(keyboardList).toContain('data-layout="column"');
    expect(keyboardList).toContain('flex-col');
    expect(keyboardList).not.toContain('flex-row');
  });
});

describe('TerminalSettingsPanel predictive echo', () => {
  function checkedState(html: string, mode: string): string {
    const tag = radioTag(html, `predictive-echo-option-${mode}`);
    return tag.match(/aria-checked="(true|false)"/)?.[1] ?? '';
  }

  test('渲染预测回显三态，默认选中自动', () => {
    const html = render(<TerminalSettingsPanel showPreview={false} showShortcuts={false} />);
    expect(html).toContain('预测回显');
    expect(html).toContain('网络延迟较高时先在本地显示输入，带下划线的字符等待服务器确认');
    expect(checkedState(html, 'auto')).toBe('true');
    expect(checkedState(html, 'on')).toBe('false');
    expect(checkedState(html, 'off')).toBe('false');
    expect(html).toContain('自动');
    expect(html).toContain('开启');
    expect(html).toContain('关闭');
  });

  test('全屏应用内预测开关默认开启', () => {
    const html = render(<TerminalSettingsPanel showPreview={false} showShortcuts={false} />);
    const tag = html.match(/<[^>]*data-testid="predictive-echo-in-tui"[^>]*>/)?.[0] ?? '';
    expect(tag).toContain('aria-checked="true"');
  });
});
