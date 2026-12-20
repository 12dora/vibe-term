import { describe, expect, test } from 'bun:test';
import type { FileErrorCode } from '@vibeterm/shared';
import { fileErrorFromEvent, httpStatusForCode } from './file-errors';

describe('httpStatusForCode / fileErrorFromEvent', () => {
  test('已知错误码还原对应 HTTP 状态码', () => {
    expect(httpStatusForCode('not_found')).toBe(404);
    expect(httpStatusForCode('permission_denied')).toBe(403);
    expect(httpStatusForCode('timeout')).toBe(504);
  });

  test('缺失、未知或 Object.prototype 键安全回落 500', () => {
    expect(httpStatusForCode(undefined)).toBe(500);
    for (const bad of ['unexpected', 'toString', 'constructor', 'valueOf', '__proto__']) {
      expect(httpStatusForCode(bad as unknown as FileErrorCode)).toBe(500);
      const err = fileErrorFromEvent({ code: bad as unknown as FileErrorCode });
      expect(err.status).toBe(500);
      expect(err.code).toBe(bad as unknown as FileErrorCode);
    }
  });
});
