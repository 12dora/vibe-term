import { expect, test } from 'bun:test';
import { isSideChatClose, resolveCodexHeaderClick } from './codex-click';

test('只识别侧聊关闭按钮，排除正文、加号和多个关闭按钮', () => {
  const line = ' 1 × 2 │ Side chat  ×    +  ›';
  expect(isSideChatClose(line, line.indexOf('×') + 1)).toBeFalse();
  expect(isSideChatClose(line, line.lastIndexOf('×') + 1)).toBeTrue();
  expect(isSideChatClose(line, line.indexOf('+') + 1)).toBeFalse();
  expect(isSideChatClose(' Side 2    ×   +  ›', 12)).toBeTrue();
  expect(isSideChatClose(' Side ×  ×   +  ›', 10)).toBeFalse();
  expect(isSideChatClose('对话│ Side 2  ×   +  ›', 15)).toBeTrue();
});

test('首行点击在发送前复核前台程序和备用屏，普通点击原样上报', async () => {
  const header = ' Side 2    ×   +  ›';
  const click = new TextEncoder().encode('\x1b[<0;12;1M');
  const resolve = (currentCommand: string, alternateScreen: boolean, text = header) =>
    resolveCodexHeaderClick(
      {
        capturePaneText: async () => text,
        getPaneInfo: async () => ({
          currentCommand,
          alternateScreen,
          cursorX: null,
          cursorY: null,
          cols: 80,
          rows: 24,
        }),
      },
      '%1',
      click,
      12
    );
  expect(await resolve('bash', true)).toBeNull();
  expect(await resolve('codex', false)).toBeNull();
  expect(await resolve('codex', true, 'other')).toBe(click);
  expect(new TextDecoder().decode((await resolve('codex', true)) ?? undefined)).toBe('\x18l\x18w');
});
