import { describe, expect, test } from 'bun:test';
import { keepsTabFocus } from './use-keep-tab-focus';

describe('keepsTabFocus', () => {
  test('arrow keys, Home and End keep moving between tabs', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      expect(keepsTabFocus(key)).toBe(true);
    }
  });

  test('any other key hands focus back to the browser', () => {
    for (const key of ['Tab', 'Enter', ' ', 'ArrowDown', 'ArrowUp', 'Escape', 'a']) {
      expect(keepsTabFocus(key)).toBe(false);
    }
  });
});
