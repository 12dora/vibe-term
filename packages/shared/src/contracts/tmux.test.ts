import { describe, expect, test } from 'bun:test';
import { isCodexCommand } from './tmux';

describe('isCodexCommand', () => {
  test('matches exact codex basename', () => {
    for (const command of ['codex', ' codex ', '/usr/local/bin/codex', './codex']) {
      expect(isCodexCommand(command)).toBe(true);
    }
  });

  test('rejects non-exact names, shells, and empty values', () => {
    for (const command of [
      undefined,
      null,
      '',
      '   ',
      'codex-cli',
      'mycodex',
      'Codex',
      'CODEX',
      '-codex',
      'codex --help',
      '/usr/local/bin/codex/',
      'bash',
      'zsh',
      'claude',
    ]) {
      expect(isCodexCommand(command)).toBe(false);
    }
  });
});
