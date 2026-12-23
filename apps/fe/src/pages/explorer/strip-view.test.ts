import { describe, expect, test } from 'bun:test';
import type { ExplorerPane } from '@vibeterm/stores';
import { stripTabsView, tabIdForKey } from './strip-view';

const left: ExplorerPane = { id: 'p1', tabIds: ['a', 'b'], activeTabId: 'a' };
const right: ExplorerPane = { id: 'p2', tabIds: ['c'], activeTabId: 'c' };

describe('stripTabsView', () => {
  test('a regular strip lists only its own pane', () => {
    const view = stripTabsView([left, right], right, false);
    expect(view.tabIds).toEqual(['c']);
    expect(view.ownerOf.get('c')).toBe(right);
    expect(view.ownerOf.has('a')).toBe(false);
  });

  test('a merged strip lists every pane in pane order', () => {
    const view = stripTabsView([left, right], right, true);
    expect(view.tabIds).toEqual(['a', 'b', 'c']);
    expect(view.ownerOf.get('a')).toBe(left);
    expect(view.ownerOf.get('b')).toBe(left);
    expect(view.ownerOf.get('c')).toBe(right);
  });

  test('a tab id listed twice is kept once', () => {
    const dup: ExplorerPane = { id: 'p3', tabIds: ['a'], activeTabId: 'a' };
    expect(stripTabsView([left, dup], left, true).tabIds).toEqual(['a', 'b']);
  });
});

describe('tabIdForKey', () => {
  const ids = ['a', 'b', 'c'];

  test('arrow keys move to the adjacent tab', () => {
    expect(tabIdForKey(ids, 'b', 'ArrowRight')).toBe('c');
    expect(tabIdForKey(ids, 'b', 'ArrowLeft')).toBe('a');
  });

  test('does not wrap at the ends', () => {
    expect(tabIdForKey(ids, 'a', 'ArrowLeft')).toBeNull();
    expect(tabIdForKey(ids, 'c', 'ArrowRight')).toBeNull();
  });

  test('Home and End jump to the first and last tab', () => {
    expect(tabIdForKey(ids, 'b', 'Home')).toBe('a');
    expect(tabIdForKey(ids, 'b', 'End')).toBe('c');
  });

  test('unknown tab or key has no target', () => {
    expect(tabIdForKey(ids, 'x', 'Home')).toBeNull();
    expect(tabIdForKey(ids, 'b', 'ArrowDown')).toBeNull();
  });
});
