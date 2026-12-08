// 改动文件口径（单测 test:changed 与 e2e test:e2e:changed 共用）：工作区相对 HEAD + 未跟踪文件，
// 给 base 时并入 <base>...HEAD 的已提交改动。--no-renames：改名同时列出旧路径，仍导入旧路径的文件才会被选中。
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

function gitNameOnly(args: string[], cwd: string): string[] {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error((result.stderr || `git ${args.join(' ')} failed`).trim());
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function collectChangedFiles(base?: string, cwd = ROOT): string[] {
  const diff = ['diff', '--name-only', '--no-renames'];
  return [
    ...new Set([
      ...gitNameOnly([...diff, 'HEAD'], cwd),
      ...gitNameOnly(['ls-files', '--others', '--exclude-standard'], cwd),
      ...(base ? gitNameOnly([...diff, `${base}...HEAD`], cwd) : []),
    ]),
  ];
}

// --base 的取值校验：缺失或像另一个参数（以 - 开头）都拒绝。
export function parseBaseRef(ref: string | undefined): string {
  if (!ref || ref.startsWith('-')) throw new Error('--base 需要一个 git 引用');
  return ref;
}
