import { isDotEntry, basename as posixBasename } from '@vibeterm/shared';
export { isDotEntry, posixBasename };
export function posixJoin(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export function isEmptyOrDotEntry(name: string): boolean {
  return name === '' || isDotEntry(name);
}
