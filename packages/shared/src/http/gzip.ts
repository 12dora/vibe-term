// 静态资源的确定性 gzip 压缩（固定 mtime=0、OS=255，保证相同输入产出一致字节）。
// Node-only（node:zlib）；不要从浏览器 barrel 再导出。

import { gzipSync } from 'node:zlib';

const GZIP_MTIME_OFFSET = 4;
const GZIP_OS_OFFSET = 9;
const GZIP_OS_UNKNOWN = 255;

export function gzipBytes(raw: Uint8Array): Uint8Array {
  const out = gzipSync(raw, { level: 9 });
  out[GZIP_MTIME_OFFSET] = 0;
  out[GZIP_MTIME_OFFSET + 1] = 0;
  out[GZIP_MTIME_OFFSET + 2] = 0;
  out[GZIP_MTIME_OFFSET + 3] = 0;
  out[GZIP_OS_OFFSET] = GZIP_OS_UNKNOWN;
  return out;
}
