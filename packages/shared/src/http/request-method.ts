export function isGetOrHeadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}
