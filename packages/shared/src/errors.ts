/** 把任意 catch 到的值收敛成一句人类可读的错误文本：`Error` 取 `message`，其余走 `String()`。 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 判定 Node/POSIX errno 错误是否属于权限拒绝（`EACCES` / `EPERM`）。 */
export function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !('code' in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'EACCES' || code === 'EPERM';
}
