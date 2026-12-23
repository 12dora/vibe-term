import { describe, expect, test } from 'bun:test';
import { TONE_CLASS } from './tone';

describe('TONE_CLASS', () => {
  test('状态色只用主题令牌，不写死色板', () => {
    const classes = Object.values(TONE_CLASS).flatMap((surface) => Object.values(surface));
    for (const className of classes) {
      expect(className).not.toMatch(/(emerald|amber|orange|red|green|yellow|gray)-\d/);
    }
  });

  test('同一档在各表面取同一个令牌', () => {
    expect(TONE_CLASS.badge.ok).toContain('text-success');
    expect(TONE_CLASS.dot.ok).toBe('bg-success-fill');
    expect(TONE_CLASS.text.ok).toBe('text-success');
    expect(TONE_CLASS.badge.warn).toContain('text-warning');
    expect(TONE_CLASS.chip.warn).toContain('text-warning');
    expect(TONE_CLASS.text.warn).toBe('text-warning');
    expect(TONE_CLASS.chip.blocked).toContain('text-destructive');
    expect(TONE_CLASS.text.blocked).toBe('text-destructive');
  });
});
