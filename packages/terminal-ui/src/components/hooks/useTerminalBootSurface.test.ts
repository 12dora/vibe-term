import { describe, expect, test } from 'bun:test';
import { isAlternateMouseEnabled } from './useTerminalBootSurface';

const codexSession = {
  windows: [
    {
      panes: [
        { id: '%1', currentCommand: 'codex' },
        { id: '%2', currentCommand: 'zsh' },
      ],
    },
    {
      panes: [{ id: '%3', currentCommand: '/usr/local/bin/codex' }],
    },
  ],
};

describe('isAlternateMouseEnabled', () => {
  test('仅目标 pane 运行 codex 且允许转发输入时启用', () => {
    expect(isAlternateMouseEnabled(true, codexSession, '%1')).toBe(true);
    expect(isAlternateMouseEnabled(true, codexSession, '%3')).toBe(true);
    expect(isAlternateMouseEnabled(true, codexSession, '%2')).toBe(false);
    expect(isAlternateMouseEnabled(true, codexSession, '%99')).toBe(false);
  });

  test('恢复静音（canForwardInput=false）或缺少会话时关闭', () => {
    expect(isAlternateMouseEnabled(false, codexSession, '%1')).toBe(false);
    expect(isAlternateMouseEnabled(true, null, '%1')).toBe(false);
    expect(isAlternateMouseEnabled(true, undefined, '%1')).toBe(false);
  });

  test('前台切换到其他程序后关闭', () => {
    const switched = {
      windows: [{ panes: [{ id: '%1', currentCommand: 'vim' }] }],
    };
    expect(isAlternateMouseEnabled(true, switched, '%1')).toBe(false);
  });
});
