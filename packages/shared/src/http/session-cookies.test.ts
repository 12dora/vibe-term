import { describe, expect, test } from 'bun:test';
import {
  NODE_SESSION_COOKIE_PREFIXES,
  nodeSessionCookieName,
  parseSetSessionHeader,
} from './session-cookies';

describe('session cookies', () => {
  test('cookie 名与读取顺序', () => {
    expect(NODE_SESSION_COOKIE_PREFIXES).toEqual(['vibeterm_s_', 'tmex_s_']);
    expect(nodeSessionCookieName('self')).toBe('vibeterm_s_self');
  });

  test('parses the internal set-session header', () => {
    expect(parseSetSessionHeader('sid-1;3600')).toEqual({ sid: 'sid-1', maxAgeSec: 3600 });
    expect(parseSetSessionHeader(' sid-1 ; 3600 ')).toEqual({ sid: 'sid-1', maxAgeSec: 3600 });
    expect(parseSetSessionHeader(';0')).toEqual({ sid: '', maxAgeSec: 0 });
    expect(parseSetSessionHeader('sid-1;abc')).toBeNull();
    expect(parseSetSessionHeader('garbage')).toBeNull();
  });
});
