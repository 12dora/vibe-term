// 文件树的纯逻辑：路径换算、展开态修正、上传前的体积分流、rsync 缺失的安装目标解析。

import type { FileErrorCode, FileRootDto, MoveFileItemResult } from '@vibeterm/shared';
import { basename as nodeBasename, dirname as parentOf } from '@vibeterm/shared';

export { nodeBasename, parentOf };

export const FILE_ROOTS_QUERY_KEY = ['files', 'roots'] as const;

// 相对于树根的路径：剥离 root 前缀；root 自身返回 '.'。
export function relativeToRoot(rootPath: string, path: string): string {
  if (path === rootPath) return '.';
  const prefix = rootPath === '/' ? '/' : `${rootPath}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function fileErrorKey(code?: FileErrorCode): string {
  return `files.error.${code ?? 'unknown'}`;
}

// 外部 OS 文件拖入判定：Firefox 的 dataTransfer.types 是 DOMStringList（无 includes），故 Array.from。
export function dataTransferHasFiles(types: Iterable<string> | ArrayLike<string>): boolean {
  return Array.from(types).includes('Files');
}

export type RsyncMissingSide = 'local' | 'remote';

export function rsyncMissingSide(code?: FileErrorCode): RsyncMissingSide | null {
  if (code === 'rsync_missing_remote') return 'remote';
  if (code === 'rsync_missing_local') return 'local';
  return null;
}

// rsync 缺失时该往哪台设备装：远端缺失装在该 root 的设备上；
// 本地缺失时，本地 root 装自己，SSH root 装本机设备。
export function resolveRsyncInstallDeviceId(
  root: Pick<FileRootDto, 'deviceId' | 'deviceType'>,
  side: RsyncMissingSide,
  localDeviceId: string | null
): string | null {
  if (side === 'remote') return root.deviceId;
  return root.deviceType === 'local' ? root.deviceId : localDeviceId;
}

// reconcile：成功刷新后，「曾展开但已消失」的直接子目录应折叠。
// 必须排除本节点自身（path === '/' 时 parentOf('/') === '/' 会误判自身为子，
// 导致根 '/' 加载后自己折叠 → 闪一下就收起）。
export function staleChildExpansionPaths(
  expandedKeys: Iterable<string>,
  rootId: string,
  path: string,
  childDirPaths: ReadonlySet<string>
): string[] {
  const prefix = `${rootId}\n`;
  const stale: string[] = [];
  for (const key of expandedKeys) {
    if (!key.startsWith(prefix)) continue;
    const p = key.slice(prefix.length);
    if (p !== path && parentOf(p) === path && !childDirPaths.has(p)) stale.push(p);
  }
  return stale;
}

export interface UploadPlan<T> {
  accepted: T[];
  oversized: T[];
}

// 上传前按传输上限分流：超限文件只提示、不发起请求。
export function planUpload<T extends { size: number }>(
  files: readonly T[],
  maxBytes: number
): UploadPlan<T> {
  const accepted: T[] = [];
  const oversized: T[] = [];
  for (const file of files) {
    if (file.size > maxBytes) oversized.push(file);
    else accepted.push(file);
  }
  return { accepted, oversized };
}

export interface PathBreadcrumb {
  label: string;
  path: string;
}

/** `/a/b` → 根 + 每一级；非绝对路径没有面包屑。 */
export function pathBreadcrumbs(path: string): PathBreadcrumb[] {
  if (!path.startsWith('/')) return [];
  const crumbs: PathBreadcrumb[] = [{ label: '/', path: '/' }];
  let acc = '';
  for (const segment of path.split('/').filter(Boolean)) {
    acc += `/${segment}`;
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

/** 键盘上下移动高亮；-1 表示未高亮，越界按边界夹紧。 */
export function moveHighlight(count: number, current: number, delta: number): number {
  if (count <= 0) return -1;
  const next = current + delta;
  if (next < 0) return 0;
  return next > count - 1 ? count - 1 : next;
}

export interface HighlightArrowKeyEvent {
  key: string;
  target: EventTarget | { tagName?: string } | null;
  preventDefault: () => void;
}

/** 列表容器的 ArrowUp/ArrowDown 高亮移动；输入框内留给光标，其余按键不处理。 */
export function handleHighlightArrowKey(
  event: HighlightArrowKeyEvent,
  onMove: (delta: -1 | 1) => void
): boolean {
  const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (delta === 0) return false;
  if (event.target && 'tagName' in event.target && event.target.tagName === 'INPUT') return true;
  event.preventDefault();
  onMove(delta);
  return true;
}

/** 真正换了位置的移动项（原地 no-op 不算）。 */
export function relocatedMoveItems(
  results: readonly MoveFileItemResult[]
): Array<{ from: string; to: string }> {
  const moved: Array<{ from: string; to: string }> = [];
  for (const item of results) {
    if (item.ok && item.dest !== undefined && item.dest !== item.path) {
      moved.push({ from: item.path, to: item.dest });
    }
  }
  return moved;
}
