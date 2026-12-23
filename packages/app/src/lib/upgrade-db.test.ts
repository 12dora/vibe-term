import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathExists } from './fs-utils';
import { copyDbTrio, copyPreflightDb, restoreDbTrio, vacuumIntoScript } from './upgrade-db';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('restoreDbTrio', () => {
  test('removes leftover WAL/SHM then restores exactly the backed-up set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibeterm-db-'));
    tempDirs.push(root);
    const live = join(root, 'data');
    const backup = join(root, 'backup');
    await mkdir(live, { recursive: true });
    await mkdir(backup, { recursive: true });
    const destDb = join(live, 'vibeterm.db');
    await writeFile(destDb, 'new-db');
    await writeFile(`${destDb}-wal`, 'new-wal');
    await writeFile(`${destDb}-shm`, 'new-shm');
    await writeFile(join(backup, 'vibeterm.db'), 'old-db');

    await restoreDbTrio(backup, destDb);

    expect(await readFile(destDb, 'utf8')).toBe('old-db');
    expect(await pathExists(`${destDb}-wal`)).toBe(false);
    expect(await pathExists(`${destDb}-shm`)).toBe(false);
    expect((await lstat(destDb)).mode & 0o777).toBe(0o600);
  });

  test('restores wal and shm when the backup contains them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibeterm-db-full-'));
    tempDirs.push(root);
    const live = join(root, 'data');
    const backup = join(root, 'backup');
    await mkdir(live, { recursive: true });
    await mkdir(backup, { recursive: true });
    const destDb = join(live, 'vibeterm.db');
    await writeFile(destDb, 'new-db');
    await writeFile(`${destDb}-wal`, 'new-wal');
    await writeFile(join(backup, 'vibeterm.db'), 'old-db');
    await writeFile(join(backup, 'vibeterm.db-wal'), 'old-wal');

    await restoreDbTrio(backup, destDb);

    expect(await readFile(destDb, 'utf8')).toBe('old-db');
    expect(await readFile(`${destDb}-wal`, 'utf8')).toBe('old-wal');
    expect(await pathExists(`${destDb}-shm`)).toBe(false);
    expect((await readdir(live)).sort()).toEqual(['vibeterm.db', 'vibeterm.db-wal']);
  });

  test('keeps the live database when the backup has none', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibeterm-db-none-'));
    tempDirs.push(root);
    await mkdir(join(root, 'backup'), { recursive: true });
    const destDb = join(root, 'vibeterm.db');
    await writeFile(destDb, 'live-db');
    await restoreDbTrio(join(root, 'backup'), destDb);
    expect(await readFile(destDb, 'utf8')).toBe('live-db');
  });
});

describe('copyDbTrio', () => {
  test('copies only existing members of the trio', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibeterm-db-copy-'));
    tempDirs.push(root);
    const srcDb = join(root, 'vibeterm.db');
    await writeFile(srcDb, 'db');
    await writeFile(`${srcDb}-wal`, 'wal');
    const dest = join(root, 'out');
    const copied = await copyDbTrio(srcDb, dest);
    expect(copied).toHaveLength(2);
    expect(await readFile(join(dest, 'vibeterm.db'), 'utf8')).toBe('db');
    expect(await pathExists(join(dest, 'vibeterm.db-shm'))).toBe(false);
    expect((await lstat(join(dest, 'vibeterm.db'))).mode & 0o777).toBe(0o600);
    expect((await lstat(join(dest, 'vibeterm.db-wal'))).mode & 0o777).toBe(0o600);
  });
});

describe('copyPreflightDb', () => {
  test('vacuum script reads argv[1] and argv[2] and rejects empty paths', () => {
    expect(vacuumIntoScript()).toContain('process.argv[1]');
    expect(vacuumIntoScript()).toContain('process.argv[2]');
    expect(vacuumIntoScript()).toContain('if (!src || !dest)');
  });

  test('VACUUM INTO copies a real sqlite database', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibeterm-db-vacuum-'));
    tempDirs.push(root);
    const srcDb = join(root, 'vibeterm.db');
    const db = new Database(srcDb);
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    db.run("INSERT INTO items (name) VALUES ('alpha')");
    db.close();
    const destDir = join(root, 'out');
    await copyPreflightDb(srcDb, destDir, process.execPath);
    const dest = new Database(join(destDir, 'vibeterm.db'));
    try {
      expect(dest.query('SELECT name FROM items').get()).toEqual({ name: 'alpha' });
    } finally {
      dest.close();
    }
  });

  test('passes src and dest after -e to spawnSync', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibeterm-db-argv-'));
    tempDirs.push(root);
    const srcDb = join(root, 'vibeterm.db');
    await writeFile(srcDb, 'db');
    let captured: string[] = [];
    await copyPreflightDb(srcDb, join(root, 'out'), '/usr/bin/bun', ((cmd, args) => {
      captured = args as string[];
      return { status: 1, stdout: '', stderr: 'fail' };
    }) as typeof import('node:child_process').spawnSync);
    expect(captured[0]).toBe('-e');
    expect(captured[2]).toBe(srcDb);
    expect(captured[3]).toBe(join(root, 'out', 'vibeterm.db'));
  });
});
