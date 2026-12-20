// label 输入框受控回写草稿（输入即生效，无额外失焦提交）；payload 维持本地草稿 + 失焦提交。
// bun test 无 DOM：mock 包住 @vibeterm/ui/input（转发真实实现）拿到输入框 props，直接调它的回调。

import { describe, expect, mock, test } from 'bun:test';
import { I18N_RESOURCES } from '@vibeterm/shared';
import type { TerminalShortcutItem } from '@vibeterm/shared';
import i18next from 'i18next';
import type { ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';

type CapturedInput = {
  'data-testid'?: string;
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onBlur?: () => void;
};

type CapturedButton = {
  'data-testid'?: string;
  'aria-label'?: string;
  onClick?: () => void;
};

const realInput = (await import('@vibeterm/ui/input')) as unknown as Record<string, unknown>;
const RealInput = realInput.Input as ComponentType<CapturedInput>;
const captured: CapturedInput[] = [];

const realButton = (await import('@vibeterm/ui/button')) as unknown as Record<string, unknown>;
const RealButton = realButton.Button as ComponentType<CapturedButton>;
const capturedButtons: CapturedButton[] = [];

mock.module('@vibeterm/ui/input', () => ({
  ...realInput,
  Input: (props: CapturedInput) => {
    captured.push(props);
    return <RealInput {...props} />;
  },
}));

mock.module('@vibeterm/ui/button', () => ({
  ...realButton,
  Button: (props: CapturedButton) => {
    capturedButtons.push(props);
    return <RealButton {...props} />;
  },
}));

const { ShortcutList } = await import('./shortcut-list');

const i18n = i18next.createInstance();
await i18n.init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  resources: I18N_RESOURCES,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

const ITEMS: TerminalShortcutItem[] = [
  { id: 'a', type: 'send', label: 'ESC', payload: '\x1b' },
  { id: 'b', type: 'action', action: 'toggleKeyboard', label: '' },
];

function renderList(
  onLabelChange: (id: string, label: string) => void,
  onEditKeyboard: (id: string) => void = () => undefined,
  onPayloadChange: (id: string, payload: string) => void = () => undefined
): { inputs: CapturedInput[]; buttons: CapturedButton[] } {
  captured.length = 0;
  capturedButtons.length = 0;
  renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <ShortcutList
        items={ITEMS}
        onReorder={() => undefined}
        onLabelChange={onLabelChange}
        onPayloadChange={onPayloadChange}
        onEditKeyboard={onEditKeyboard}
        onRemove={() => undefined}
      />
    </I18nextProvider>
  );
  return { inputs: captured.slice(), buttons: capturedButtons.slice() };
}

function labelInput(inputs: CapturedInput[], id: string): CapturedInput {
  const found = inputs.find((props) => props['data-testid'] === `shortcut-editor-label-${id}`);
  if (!found) throw new Error(`label input ${id} not rendered`);
  return found;
}

function payloadInput(inputs: CapturedInput[], id: string): CapturedInput {
  const found = inputs.find((props) => props['data-testid'] === `shortcut-editor-payload-${id}`);
  if (!found) throw new Error(`payload input ${id} not rendered`);
  return found;
}

describe('ShortcutList 的 label 与 payload 输入框', () => {
  test('send 行 label 每次输入立即回写草稿，失焦不再额外提交', () => {
    const commits: Array<[string, string]> = [];
    const input = labelInput(renderList((id, label) => commits.push([id, label])).inputs, 'a');
    expect(input.value).toBe('ESC');
    expect(input.onBlur).toBeUndefined();
    input.onChange?.({ target: { value: 'ES' } });
    input.onChange?.({ target: { value: 'E' } });
    input.onChange?.({ target: { value: 'EXIT' } });
    expect(commits).toEqual([
      ['a', 'ES'],
      ['a', 'E'],
      ['a', 'EXIT'],
    ]);
    input.onBlur?.();
    expect(commits).toEqual([
      ['a', 'ES'],
      ['a', 'E'],
      ['a', 'EXIT'],
    ]);
  });

  test('action 行 label 每次输入立即回写草稿，失焦不再额外提交', () => {
    const commits: Array<[string, string]> = [];
    const input = labelInput(renderList((id, label) => commits.push([id, label])).inputs, 'b');
    expect(input.value).toBe('');
    expect(input.onBlur).toBeUndefined();
    input.onChange?.({ target: { value: '键' } });
    input.onChange?.({ target: { value: '键盘' } });
    expect(commits).toEqual([
      ['b', '键'],
      ['b', '键盘'],
    ]);
    input.onBlur?.();
    expect(commits).toEqual([
      ['b', '键'],
      ['b', '键盘'],
    ]);
  });

  test('send 行手动转义 payload 保持失焦提交', () => {
    const commits: Array<[string, string]> = [];
    const input = payloadInput(
      renderList(
        () => undefined,
        () => undefined,
        (id, payload) => commits.push([id, payload])
      ).inputs,
      'a'
    );
    expect(input.value).toBe('\\e');
    input.onChange?.({ target: { value: '\\r' } });
    expect(commits).toEqual([]);
    input.onBlur?.();
    expect(commits).toEqual([['a', '\x1b']]);
  });
});

describe('ShortcutList 的虚拟键盘编辑入口', () => {
  test('仅 send 行渲染可访问的键盘编辑按钮并保留手动 payload 输入框', () => {
    const editedIds: string[] = [];
    const { inputs, buttons } = renderList(
      () => undefined,
      (id) => editedIds.push(id)
    );

    expect(inputs.some((props) => props['data-testid'] === 'shortcut-editor-payload-a')).toBe(true);

    const sendEditBtn = buttons.find(
      (props) => props['data-testid'] === 'shortcut-keyboard-edit-a'
    );
    expect(sendEditBtn).toBeDefined();
    expect(sendEditBtn?.['aria-label']).toBe(i18n.t('settings.terminal.shortcuts.keyboard.edit'));
    sendEditBtn?.onClick?.();
    expect(editedIds).toEqual(['a']);

    expect(buttons.some((props) => props['data-testid'] === 'shortcut-keyboard-edit-b')).toBe(
      false
    );
  });
});
