import { describe, expect, test } from 'bun:test';
import {
  FILE_ERROR_HTTP_STATUS,
  type FileErrorCode,
  fileErrorHttpStatus,
  isFileErrorCode,
} from './files';

const PROTOTYPE_KEYS = ['toString', 'valueOf', 'constructor', 'hasOwnProperty', '__proto__'];

describe('FILE_ERROR_HTTP_STATUS / isFileErrorCode / fileErrorHttpStatus', () => {
  test('所有已知 FileErrorCode 均可通过类型守卫并映射到预期 HTTP 状态码', () => {
    const entries = Object.entries(FILE_ERROR_HTTP_STATUS) as Array<[FileErrorCode, number]>;
    for (const [code, status] of entries) {
      expect(isFileErrorCode(code)).toBe(true);
      expect(fileErrorHttpStatus(code)).toBe(status);
    }
    expect(fileErrorHttpStatus('not_found')).toBe(404);
    expect(fileErrorHttpStatus('too_large')).toBe(413);
    expect(fileErrorHttpStatus('timeout')).toBe(504);
  });

  test('拒绝未知字符串、非字符串与 Object.prototype 键并回落 500', () => {
    const untrusted: unknown[] = [
      ...PROTOTYPE_KEYS,
      'NODE_LOGIN_REQUIRED',
      'unexpected_code',
      '',
      undefined,
      null,
      404,
      {},
    ];
    for (const value of untrusted) {
      expect(isFileErrorCode(value)).toBe(false);
      expect(fileErrorHttpStatus(value)).toBe(500);
    }
  });
});
