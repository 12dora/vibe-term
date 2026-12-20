import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_PACKAGE_NAMES } from '../../../shared/src/version';
import { t } from '../i18n';
import { pathExists, readText } from './fs-utils';

export interface PackageLayout {
  packageRoot: string;
  cliDistPath: string;
  /** 客户端命令组（@vibeterm/cli）的 bundle；≤2.0.8 的包里没有这个文件。 */
  cliClientBundlePath: string;
  runtimeDirPath: string;
  resourceFePath: string;
  resourceDrizzlePath: string;
}

export interface InstallLayout {
  installDir: string;
  runtimeDir: string;
  runtimeServerPath: string;
  runtimeCliAuthPath: string;
  bunBin?: string;
  resourcesDir: string;
  feDir: string;
  drizzleDir: string;
  nativeDir: string;
  envPath: string;
  runScriptPath: string;
  metaPath: string;
  cliDir: string;
  versionsDir: string;
  currentLink: string;
  stagingDir: string;
  backupsDir: string;
  journalPath: string;
  lockPath: string;
}

export function runtimeChunksDir(runtimeDirPath: string): string {
  return join(runtimeDirPath, 'chunks');
}

export async function assertRuntimeBundle(runtimeDirPath: string): Promise<void> {
  const serverJs = join(runtimeDirPath, 'server.js');
  if (!(await pathExists(serverJs))) {
    throw new Error(t('errors.layout.runtimeMissing', { path: serverJs }));
  }
  const text = await readText(serverJs);
  if (!text.includes('chunks/')) return;
  const chunksDir = runtimeChunksDir(runtimeDirPath);
  if (!(await pathExists(chunksDir))) {
    throw new Error(t('errors.layout.runtimeMissing', { path: chunksDir }));
  }
}

export const VERSIONED_ARTIFACT_DIRS = ['cli', 'runtime', 'resources', 'native'] as const;

function versionedPaths(root: string) {
  return {
    runtimeDir: join(root, 'runtime'),
    runtimeServerPath: join(root, 'runtime', 'server.js'),
    runtimeCliAuthPath: join(root, 'runtime', 'cli-auth.js'),
    resourcesDir: join(root, 'resources'),
    feDir: join(root, 'resources', 'fe-dist'),
    drizzleDir: join(root, 'resources', 'gateway-drizzle'),
    nativeDir: join(root, 'native'),
    cliDir: join(root, 'cli'),
  };
}

function stablePaths(installDir: string) {
  return {
    installDir,
    envPath: join(installDir, 'app.env'),
    runScriptPath: join(installDir, 'run.sh'),
    metaPath: join(installDir, 'install-meta.json'),
    versionsDir: join(installDir, 'versions'),
    currentLink: join(installDir, 'current'),
    stagingDir: join(installDir, 'staging'),
    backupsDir: join(installDir, 'backups'),
    journalPath: join(installDir, 'upgrade-state.json'),
    lockPath: join(installDir, 'upgrade.lock'),
  };
}

export function hasCurrentLayout(installDir: string): boolean {
  return existsSync(join(installDir, 'current'));
}

export function currentRuntimePaths(installDir: string) {
  return versionedPaths(join(installDir, 'current'));
}

export function createVersionLayout(installDir: string, version: string): InstallLayout {
  const root = join(installDir, 'versions', version);
  return {
    ...stablePaths(installDir),
    ...versionedPaths(root),
  };
}

export function createLegacyLayout(installDir: string): InstallLayout {
  return {
    ...stablePaths(installDir),
    ...versionedPaths(installDir),
  };
}

export function createInstallLayout(installDir: string): InstallLayout {
  if (hasCurrentLayout(installDir)) {
    return {
      ...stablePaths(installDir),
      ...versionedPaths(join(installDir, 'current')),
    };
  }
  return createLegacyLayout(installDir);
}

/** 改名后 CLI 包名 / bin 名都变了；旧名必须继续认，否则从旧 tarball 驱动的 apply 找不到包根。 */
async function locatePackageRoot(startDir: string): Promise<string> {
  let current = startDir;

  while (true) {
    const packageJsonPath = join(current, 'package.json');
    if (await pathExists(packageJsonPath)) {
      const parsed = await readText(packageJsonPath)
        .then(
          (content) =>
            JSON.parse(content) as {
              name?: unknown;
              bin?: unknown;
            }
        )
        .catch(() => null);

      if (parsed) {
        const name = typeof parsed.name === 'string' ? parsed.name : '';
        const bin =
          typeof parsed.bin === 'object' && parsed.bin !== null
            ? (parsed.bin as Record<string, unknown>)
            : null;
        const hasCliBin =
          bin !== null && RELEASE_PACKAGE_NAMES.some((key) => typeof bin[key] === 'string');

        if (RELEASE_PACKAGE_NAMES.some((pkgName) => pkgName === name) && hasCliBin) {
          return current;
        }
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      throw new Error(t('errors.layout.packageRootNotFound'));
    }

    current = parent;
  }
}

export async function resolvePackageLayout(fromModuleUrl: string): Promise<PackageLayout> {
  const currentDir = dirname(fileURLToPath(fromModuleUrl));
  const packageRoot = await locatePackageRoot(currentDir);

  const layout: PackageLayout = {
    packageRoot,
    cliDistPath: join(packageRoot, 'dist', 'cli-node.js'),
    cliClientBundlePath: join(packageRoot, 'dist', 'cli.js'),
    runtimeDirPath: join(packageRoot, 'dist', 'runtime'),
    resourceFePath: join(packageRoot, 'resources', 'fe-dist'),
    resourceDrizzlePath: join(packageRoot, 'resources', 'gateway-drizzle'),
  };

  await assertRuntimeBundle(layout.runtimeDirPath);

  if (!(await pathExists(layout.resourceFePath))) {
    throw new Error(t('errors.layout.feMissing', { path: layout.resourceFePath }));
  }

  if (!(await pathExists(layout.resourceDrizzlePath))) {
    throw new Error(t('errors.layout.drizzleMissing', { path: layout.resourceDrizzlePath }));
  }

  return layout;
}

export async function packageLayoutFromRoot(packageRoot: string): Promise<PackageLayout> {
  const layout: PackageLayout = {
    packageRoot,
    cliDistPath: join(packageRoot, 'dist', 'cli-node.js'),
    cliClientBundlePath: join(packageRoot, 'dist', 'cli.js'),
    runtimeDirPath: join(packageRoot, 'dist', 'runtime'),
    resourceFePath: join(packageRoot, 'resources', 'fe-dist'),
    resourceDrizzlePath: join(packageRoot, 'resources', 'gateway-drizzle'),
  };

  await assertRuntimeBundle(layout.runtimeDirPath);
  if (!(await pathExists(layout.resourceFePath))) {
    throw new Error(t('errors.layout.feMissing', { path: layout.resourceFePath }));
  }
  if (!(await pathExists(layout.resourceDrizzlePath))) {
    throw new Error(t('errors.layout.drizzleMissing', { path: layout.resourceDrizzlePath }));
  }
  return layout;
}

export function resolveInstallDir(input: string): string {
  return resolve(input);
}
