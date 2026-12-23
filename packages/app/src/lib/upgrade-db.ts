import { spawnSync } from 'node:child_process';
import { copyFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { chmodPrivateFile, ensureDir, fsyncDirBestEffort, fsyncPath, pathExists } from './fs-utils';

export const DB_SUFFIXES = ['', '-wal', '-shm'] as const;

export type SpawnSyncFn = typeof spawnSync;

export async function copyDbTrio(srcDb: string, destDir: string): Promise<string[]> {
  await ensureDir(destDir);
  const copied: string[] = [];
  const base = basename(srcDb);
  for (const suffix of DB_SUFFIXES) {
    const src = `${srcDb}${suffix}`;
    if (!(await pathExists(src))) continue;
    const dest = join(destDir, `${base}${suffix}`);
    await copyFile(src, dest);
    fsyncPath(dest);
    await chmodPrivateFile(dest);
    copied.push(dest);
  }
  fsyncDirBestEffort(destDir);
  return copied;
}

export async function restoreDbTrio(backupDir: string, destDb: string): Promise<void> {
  await ensureDir(dirname(destDb));
  const base = basename(destDb);
  // 没有可还原的主库就一个文件都不删
  if (!(await pathExists(join(backupDir, base)))) return;
  // 先把备份完整写到旁边再改名换上：中途断电不会留下写了一半的主库。
  const staged: { from: string; to: string }[] = [];
  for (const suffix of DB_SUFFIXES) {
    const src = join(backupDir, `${base}${suffix}`);
    if (!(await pathExists(src))) continue;
    const to = `${destDb}${suffix}`;
    const from = `${to}.restoring`;
    await copyFile(src, from);
    fsyncPath(from);
    await chmodPrivateFile(from);
    staged.push({ from, to });
  }
  await rm(`${destDb}-wal`, { force: true });
  await rm(`${destDb}-shm`, { force: true });
  for (const { from, to } of staged) await rename(from, to);
  fsyncDirBestEffort(dirname(destDb));
}

export function vacuumIntoScript(): string {
  return [
    'import { Database } from "bun:sqlite";',
    'const src = process.argv[1];',
    'const dest = process.argv[2];',
    'if (!src || !dest) throw new Error("VACUUM INTO requires src and dest");',
    'const db = new Database(src);',
    'try { db.run("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}',
    'const escaped = dest.replaceAll("\'", "\'\'");',
    'db.run("VACUUM INTO \'" + escaped + "\'");',
    'db.close();',
  ].join('\n');
}

export async function copyPreflightDb(
  srcDb: string,
  destDir: string,
  bunPath: string,
  spawn: SpawnSyncFn = spawnSync
): Promise<void> {
  await ensureDir(destDir);
  const dest = join(destDir, basename(srcDb));
  const result = spawn(bunPath, ['-e', vacuumIntoScript(), srcDb, dest], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.status === 0 && (await pathExists(dest))) {
    fsyncPath(dest);
    await chmodPrivateFile(dest);
    fsyncDirBestEffort(destDir);
    return;
  }
  await copyDbTrio(srcDb, destDir);
}
