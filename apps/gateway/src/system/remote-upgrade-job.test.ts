import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  restoreSigningKeys,
  signSums,
  signedSumsFor,
  sumsTextFor,
  useTestSigningKeys,
} from '../test-support/release-signing';
import type { InstallInfo } from './install-info';
import {
  downloadVerifiedRelease,
  isReleaseVersionRetained,
  resetReleaseDownloadForTests,
  sweepReleaseCache,
} from './release-download';
import {
  LEGACY_PUSH_MAX_ATTEMPTS,
  PUSH_MAX_ATTEMPTS,
  cancelRemoteUpgradeJob,
  getRemoteUpgradeJob,
  resetRemoteUpgradeJobsForTests,
  startRemoteUpgradeJob,
  waitForRemoteUpgradeJob,
} from './remote-upgrade-job';
import { UpgradeController } from './upgrade';
import type { AuthorizedUpgradeForward } from './upgrade-service';

const tempDirs: string[] = [];
const originalReleaseCacheDir = process.env.VIBETERM_RELEASE_CACHE_DIR;

beforeAll(() => {
  useTestSigningKeys();
});

afterAll(() => {
  restoreSigningKeys();
});

/** 下载结果里的已验签 SHA256SUMS：推包前要把它交给目标，缺了整个作业都不该往下走。 */
function signed<T extends { sha256: string }>(release: T): T & { sums: string; sig: string } {
  return { ...release, ...signedSumsFor('9.9.9', release.sha256) };
}

afterEach(() => {
  resetRemoteUpgradeJobsForTests();
  resetReleaseDownloadForTests();
  if (originalReleaseCacheDir === undefined) delete process.env.VIBETERM_RELEASE_CACHE_DIR;
  else process.env.VIBETERM_RELEASE_CACHE_DIR = originalReleaseCacheDir;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempFile(bytes: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibeterm-job-pkg-'));
  tempDirs.push(dir);
  const path = join(dir, 'vibeterm-cli-9.9.9.tgz');
  writeFileSync(path, bytes);
  return path;
}

/** 退避不真等：重试用例只关心次数与偏移。 */
async function noSleep(): Promise<void> {}

const RESUME_CAPS = ['staged-package', 'upgrade-cancel', 'staged-package-resume'];

function offsetResponse(receivedBytes: number, complete = false): Response {
  return new Response(JSON.stringify({ receivedBytes, complete }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** 目标接受签名清单：推字节之前会先来这一发，用例只关心之后的推包流程。 */
function manifestAccepted(): Response {
  return new Response(JSON.stringify({ version: '9.9.9', sha256: 'ab'.repeat(32), keyId: 'tk' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function isSpeedProbeInit(init?: RequestInit): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'HEAD') return true;
  return new Headers(init?.headers).has('range');
}

function rangeTarballResponse(bytes: Uint8Array, init?: RequestInit): Response {
  const method = (init?.method ?? 'GET').toUpperCase();
  const range = new Headers(init?.headers).get('range');
  const headers: Record<string, string> = {
    'accept-ranges': 'bytes',
    'content-length': String(bytes.byteLength),
  };
  const body = Buffer.from(bytes);
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  if (!range) return new Response(body, { status: 200, headers });
  const match = /^bytes=(\d+)-(\d+)?$/.exec(range);
  if (!match) return new Response(body, { status: 200, headers });
  const start = Number(match[1]);
  const end = match[2] != null ? Number(match[2]) : bytes.byteLength - 1;
  const slice = body.subarray(start, Math.min(end + 1, body.byteLength));
  return new Response(slice, {
    status: 206,
    headers: {
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${start + slice.byteLength - 1}/${bytes.byteLength}`,
      'content-length': String(slice.byteLength),
    },
  });
}

function unreachable(): Response {
  return new Response(JSON.stringify({ code: 'NODE_UNREACHABLE', error: 'stream-aborted' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

function popRequired(): Response {
  return new Response(JSON.stringify({ code: 'POP_REQUIRED' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  });
}

function isReleaseStart(input: { method: string; path: string; body?: unknown }): boolean {
  if (input.method !== 'POST' || input.path !== '/api/system/upgrade') return false;
  const body = input.body;
  return Boolean(
    body && typeof body === 'object' && (body as { source?: string }).source === 'release'
  );
}

function unreachableRelease(): Response {
  return new Response(
    JSON.stringify({
      code: 'RELEASE_UNREACHABLE',
      verdict: 'unreachable',
      elapsedMs: 0,
      bytes: 0,
    }),
    { status: 409, headers: { 'content-type': 'application/json' } }
  );
}

function authed(nodeId: string): Request {
  return new Request('http://localhost/api/mesh/nodes/x/upgrade', {
    method: 'POST',
    headers: { cookie: `vibeterm_s_${nodeId}=remote-sid` },
  });
}

describe('RemoteUpgradeJob', () => {
  test('downloads, PUTs the tarball, POSTs staged, and hands off', async () => {
    const nodeId = 'aa'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const calls: Array<{
      method: string;
      path: string;
      body?: unknown;
      headers?: Record<string, string>;
    }> = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        const raw = input.rawBody ? await new Response(input.rawBody).bytes() : null;
        calls.push({
          method: input.method,
          path: input.path,
          body: input.body,
          headers: input.headers,
        });
        if (input.method === 'PUT') {
          expect(raw).toEqual(bytes);
          expect(input.headers?.['content-type']).toBe('application/octet-stream');
          expect(input.headers?.['content-length']).toBe(String(bytes.byteLength));
          expect(input.query).toContain('version=9.9.9');
          expect(input.query).toContain(`sha256=${sha256}`);
          return new Response(
            JSON.stringify({ version: '9.9.9', sha256, bytes: bytes.byteLength }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        return new Response(
          JSON.stringify({
            state: 'downloading',
            targetVersion: '9.9.9',
            error: null,
            startedAt: '2026-09-01T00:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    };

    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error('expected start');
    expect(started.snapshot.state).toBe('running');
    expect(getRemoteUpgradeJob(nodeId)?.state).toBe('running');

    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /api/system/upgrade/package',
      'POST /api/system/upgrade',
    ]);
    expect(calls[1]?.body).toEqual({ version: '9.9.9', source: 'staged', sha256 });
  });

  test('按目标节点版本挑资产名：<2.0.0 用改名前的旧资产，其余用新资产', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        if (input.rawBody) await new Response(input.rawBody).bytes();
        if (input.method === 'PUT') {
          return new Response(
            JSON.stringify({ version: '9.9.9', sha256, bytes: bytes.byteLength }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            state: 'downloading',
            targetVersion: '9.9.9',
            error: null,
            startedAt: '2026-09-01T00:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    };

    async function assetFor(targetCurrentVersion: string | null): Promise<string | undefined> {
      const nodeId = targetCurrentVersion === null ? '77'.repeat(16) : '88'.repeat(16);
      let requested: string | undefined;
      const started = startRemoteUpgradeJob({
        nodeId,
        version: '9.9.9',
        req: authed(nodeId),
        forward,
        targetCurrentVersion,
        download: async (_version, _signal, _onProgress, assetName) => {
          requested = assetName;
          return signed({ path, sha256, bytes: bytes.byteLength });
        },
      });
      expect(started.ok).toBe(true);
      await waitForRemoteUpgradeJob(nodeId);
      return requested;
    }

    expect(await assetFor('1.1.40')).toBe('tmex-cli-9.9.9.tgz');
    expect(await assetFor(null)).toBe('tmex-cli-9.9.9.tgz');
    expect(await assetFor('2.0.0')).toBe('vibeterm-cli-9.9.9.tgz');
  });

  test('two nodes share one download', async () => {
    const a = '11'.repeat(16);
    const b = '22'.repeat(16);
    const cacheDir = mkdtempSync(join(tmpdir(), 'vibeterm-job-share-'));
    tempDirs.push(cacheDir);
    process.env.VIBETERM_RELEASE_CACHE_DIR = cacheDir;
    const tarball = new Uint8Array([9, 8, 7]);
    const hex = createHash('sha256').update(tarball).digest('hex');
    let tarballHits = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('SHA256SUMS')) {
        const body = `${hex}  vibeterm-cli-1.0.0.tgz\n`;
        return new Response(url.endsWith('.sig') ? `${signSums(body)}\n` : body, { status: 200 });
      }
      if (!isSpeedProbeInit(init)) tarballHits += 1;
      return rangeTarballResponse(tarball, init);
    }) as typeof fetch;
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp() {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    };
    try {
      startRemoteUpgradeJob({
        nodeId: a,
        version: '1.0.0',
        req: authed(a),
        forward,
        download: (version, signal) => downloadVerifiedRelease(version, { cacheDir, signal }),
      });
      startRemoteUpgradeJob({
        nodeId: b,
        version: '1.0.0',
        req: authed(b),
        forward,
        download: (version, signal) => downloadVerifiedRelease(version, { cacheDir, signal }),
      });
      const [left, right] = await Promise.all([
        waitForRemoteUpgradeJob(a),
        waitForRemoteUpgradeJob(b),
      ]);
      expect(left.state).toBe('handed-off');
      expect(right.state).toBe('handed-off');
      expect(tarballHits).toBeLessThanOrEqual(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('下载阶段的字节进度进快照，与推包计数各记各的', async () => {
    const nodeId = 'cd'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const seen: Array<{ downloadedBytes: number; downloadTotalBytes: number }> = [];
    let releaseDownload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.rawBody) await new Response(input.rawBody).bytes();
          return new Response('{}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
      download: async (_version, _signal, onProgress) => {
        await Promise.resolve();
        onProgress?.(512, 4096);
        seen.push({
          downloadedBytes: getRemoteUpgradeJob(nodeId)?.downloadedBytes ?? -1,
          downloadTotalBytes: getRemoteUpgradeJob(nodeId)?.downloadTotalBytes ?? -1,
        });
        onProgress?.(4096, 4096);
        seen.push({
          downloadedBytes: getRemoteUpgradeJob(nodeId)?.downloadedBytes ?? -1,
          downloadTotalBytes: getRemoteUpgradeJob(nodeId)?.downloadTotalBytes ?? -1,
        });
        await gate;
        return signed({ path, sha256, bytes: bytes.byteLength });
      },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error('expected start');
    // 起步快照：两个下载计数都在，且没有借用 pushedBytes
    expect(started.snapshot.downloadedBytes).toBe(0);
    expect(started.snapshot.downloadTotalBytes).toBe(0);
    expect(started.snapshot.pushedBytes).toBe(0);

    releaseDownload();
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(seen).toEqual([
      { downloadedBytes: 512, downloadTotalBytes: 4096 },
      { downloadedBytes: 4096, downloadTotalBytes: 4096 },
    ]);
    expect(done.state).toBe('handed-off');
    // 推包字节走自己的计数：下载的 4096 没有污染 pushedBytes / totalBytes
    expect(done.downloadedBytes).toBe(4096);
    expect(done.pushedBytes).toBe(bytes.byteLength);
    expect(done.totalBytes).toBe(bytes.byteLength);
  });

  test('first forwarded 401 POP_REQUIRED finishes as auth: POP_REQUIRED and stops', async () => {
    const nodeId = 'f1'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          calls.push(`${input.method} ${input.path}`);
          return new Response(JSON.stringify({ code: 'POP_REQUIRED' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: 1 }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('auth: POP_REQUIRED');
    expect(calls).toEqual(['POST /api/system/upgrade/package/manifest']);
  });

  test('first PUT 401 POP_REQUIRED finishes as auth: POP_REQUIRED after one PUT', async () => {
    const nodeId = 'f2'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          calls.push(`${input.method} ${input.path}`);
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') {
            return new Response(JSON.stringify({ code: 'POP_REQUIRED' }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            });
          }
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: 1 }),
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('auth: POP_REQUIRED');
    expect(calls).toEqual([
      'POST /api/system/upgrade/package/manifest',
      'PUT /api/system/upgrade/package',
    ]);
  });

  test('offset GET 401 POP_REQUIRED finishes as auth: POP_REQUIRED after one GET', async () => {
    const nodeId = 'f3'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          calls.push(`${input.method} ${input.path}`);
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            return new Response(JSON.stringify({ code: 'POP_REQUIRED' }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            });
          }
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: 1 }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('auth: POP_REQUIRED');
    expect(calls).toEqual([
      'POST /api/system/upgrade/package/manifest',
      'GET /api/system/upgrade/package',
    ]);
  });

  test('gated release POST 401 POP_REQUIRED stops with no manifest, push, or forced fallback', async () => {
    const nodeId = 'f4'.repeat(16);
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel', 'release-speed-probe'],
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          const source =
            input.body && typeof input.body === 'object'
              ? (input.body as { source?: string }).source
              : undefined;
          calls.push(`${input.method} ${input.path}${source ? ` ${source}` : ''}`);
          return popRequired();
        },
      },
      download: async () => {
        throw new Error('must not download after gated release 401');
      },
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('auth: POP_REQUIRED');
    expect(calls).toEqual(['POST /api/system/upgrade release']);
  });

  test('staged start 401 POP_REQUIRED finishes as auth: POP_REQUIRED with no further calls', async () => {
    const nodeId = 'f5'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) {
            calls.push(`${input.method} ${input.path}`);
            return manifestAccepted();
          }
          if (input.rawBody) await new Response(input.rawBody).bytes();
          const source =
            input.body && typeof input.body === 'object'
              ? (input.body as { source?: string }).source
              : undefined;
          calls.push(`${input.method} ${input.path}${source ? ` ${source}` : ''}`);
          if (input.method === 'PUT') return new Response('{}', { status: 200 });
          if (input.method === 'POST' && source === 'staged') return popRequired();
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: 1 }),
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('auth: POP_REQUIRED');
    expect(calls).toEqual([
      'POST /api/system/upgrade/package/manifest',
      'PUT /api/system/upgrade/package',
      'POST /api/system/upgrade staged',
    ]);
  });

  test('staged start timeout then status probe 401 finishes as auth: POP_REQUIRED', async () => {
    const nodeId = 'f6'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      timeouts: { startMs: 40 },
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) {
            calls.push(`${input.method} ${input.path}`);
            return manifestAccepted();
          }
          if (input.rawBody) await new Response(input.rawBody).bytes();
          calls.push(`${input.method} ${input.path}`);
          if (input.method === 'PUT') return new Response('{}', { status: 200 });
          if (input.method === 'POST') {
            await new Promise(() => {});
            return new Response('never');
          }
          if (input.method === 'GET' && input.path === '/api/system/upgrade') return popRequired();
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: 1 }),
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('auth: POP_REQUIRED');
    expect(calls).toEqual([
      'POST /api/system/upgrade/package/manifest',
      'PUT /api/system/upgrade/package',
      'POST /api/system/upgrade',
      'GET /api/system/upgrade',
    ]);
  });

  test('cancel racing a push 401 ends cancelled not failed', async () => {
    const nodeId = 'f7'.repeat(16);
    const path = tempFile(new Uint8Array([1, 2, 3, 4]));
    let releasePut!: () => void;
    const holdPut = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let sawPut!: () => void;
    const gotPut = new Promise<void>((resolve) => {
      sawPut = resolve;
    });
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        if (input.method === 'PUT') {
          sawPut();
          await holdPut;
          return popRequired();
        }
        if (input.method === 'DELETE') return new Response('{}', { status: 200 });
        throw new Error(`unexpected ${input.method} ${input.path}`);
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 4 }),
      sleep: noSleep,
    });
    await gotPut;
    const cancelPromise = cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward,
    });
    releasePut();
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('cancelled');
    expect(done.error).toBe('UPGRADE_CANCELLED');
    const cancelled = await cancelPromise;
    expect(cancelled.handled).toBe(true);
  }, 8_000);

  test('download failure records which step failed', async () => {
    const nodeId = 'bb'.repeat(16);
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          throw new Error('should not forward');
        },
      },
      download: async () => {
        throw new Error('GitHub release tarball HTTP 403');
      },
    });
    expect(started.ok).toBe(true);
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('push: fetch failed; github(node, forced): unreachable');
  });

  test('push failure records status and upstream code', async () => {
    const nodeId = 'cc'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') {
            return new Response(JSON.stringify({ code: 'PACKAGE_SHA256_MISMATCH' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          throw new Error(`unexpected ${input.method}`);
        },
      },
      download: async () => signed({ path, sha256: 'ee'.repeat(32), bytes: 1 }),
    });
    expect(started.ok).toBe(true);
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('push:');
    expect(done.error).toContain('PACKAGE_SHA256_MISMATCH');
    expect(done.error).toContain('github(node, forced): unreachable');
  });

  test('推包中途断链：按目标报的偏移续传，只补发剩下的字节', async () => {
    const nodeId = '33'.repeat(16);
    const bytes = new Uint8Array(1024).map((_, i) => i % 251);
    const path = tempFile(bytes);
    const cut = 400;
    const puts: Array<{ query: string; sent: number }> = [];
    let offsetQueries = 0;
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            offsetQueries += 1;
            return offsetResponse(offsetQueries === 1 ? 0 : cut);
          }
          if (input.method === 'PUT') {
            const raw = input.rawBody
              ? await new Response(input.rawBody).bytes()
              : new Uint8Array();
            puts.push({ query: input.query ?? '', sent: raw.byteLength });
            if (puts.length === 1) return unreachable();
            expect(raw).toEqual(bytes.subarray(cut));
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    expect(started.ok).toBe(true);
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(puts).toHaveLength(2);
    expect(puts[0]?.query).not.toContain('offset=');
    expect(puts[0]?.sent).toBe(bytes.byteLength);
    expect(puts[1]?.query).toContain(`offset=${cut}`);
    expect(puts[1]?.sent).toBe(bytes.byteLength - cut);
  });

  test('目标报 complete：不再推一遍，直接进 start', async () => {
    const nodeId = '44'.repeat(16);
    const bytes = new Uint8Array(16).fill(1);
    const path = tempFile(bytes);
    const calls: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          calls.push(`${input.method} ${input.path}`);
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            return offsetResponse(bytes.byteLength, true);
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls).toEqual(['GET /api/system/upgrade/package', 'POST /api/system/upgrade']);
  });

  test('.part 写满但未提交：发一次零长度 PUT 让目标校验并提交', async () => {
    const nodeId = '77'.repeat(16);
    const bytes = new Uint8Array(128).fill(9);
    const path = tempFile(bytes);
    const calls: string[] = [];
    const puts: Array<{ query: string; sent: number; length?: string }> = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          calls.push(`${input.method} ${input.path}`);
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            return offsetResponse(bytes.byteLength, false);
          }
          if (input.method === 'PUT') {
            const raw = input.rawBody
              ? await new Response(input.rawBody).bytes()
              : new Uint8Array();
            puts.push({
              query: input.query ?? '',
              sent: raw.byteLength,
              length: input.headers?.['content-length'],
            });
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls).toEqual([
      'GET /api/system/upgrade/package',
      'PUT /api/system/upgrade/package',
      'POST /api/system/upgrade',
    ]);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.query).toContain(`offset=${bytes.byteLength}`);
    expect(puts[0]?.sent).toBe(0);
    expect(puts[0]?.length).toBe('0');
  });

  test('零长度收尾被判 sha 不符：退回整包重传一次', async () => {
    const nodeId = '88'.repeat(16);
    const bytes = new Uint8Array(96).fill(4);
    const path = tempFile(bytes);
    const puts: Array<{ query: string; sent: number }> = [];
    let offsetQueries = 0;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            offsetQueries += 1;
            return offsetResponse(bytes.byteLength, false);
          }
          if (input.method === 'PUT') {
            const raw = input.rawBody
              ? await new Response(input.rawBody).bytes()
              : new Uint8Array();
            puts.push({ query: input.query ?? '', sent: raw.byteLength });
            if (puts.length === 1) {
              return new Response(JSON.stringify({ code: 'PACKAGE_SHA256_MISMATCH' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(offsetQueries).toBe(1);
    expect(puts).toHaveLength(2);
    expect(puts[0]?.sent).toBe(0);
    expect(puts[1]?.query).not.toContain('offset=');
    expect(puts[1]?.sent).toBe(bytes.byteLength);
  });

  test('长传过程中快照的 pushedBytes 随上行进度增长', async () => {
    const nodeId = '99'.repeat(16);
    const bytes = new Uint8Array(192 * 1024).fill(6);
    const path = tempFile(bytes);
    const observed: number[] = [];
    let sawCallback = false;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method !== 'PUT' || !input.rawBody) return new Response('{}', { status: 200 });
          sawCallback = typeof input.onProgress === 'function';
          const reader = input.rawBody.getReader();
          let uploaded = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            uploaded += value.byteLength;
            input.onProgress?.(uploaded);
            observed.push(getRemoteUpgradeJob(nodeId)?.pushedBytes ?? -1);
            await Bun.sleep(1);
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(sawCallback).toBe(true);
    expect(observed.length).toBeGreaterThanOrEqual(3);
    expect(observed[0]).toBeGreaterThan(0);
    expect(observed[0]).toBeLessThan(bytes.byteLength);
    for (let i = 1; i < observed.length; i += 1) {
      expect(observed[i] as number).toBeGreaterThan(observed[i - 1] as number);
    }
    expect(observed[observed.length - 1]).toBe(bytes.byteLength);
  });

  test('重试次数用尽：按最后一次失败原因收尾，快照带上进度', async () => {
    const nodeId = '55'.repeat(16);
    const bytes = new Uint8Array(256).fill(2);
    const path = tempFile(bytes);
    let puts = 0;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            return offsetResponse(64);
          }
          if (input.method === 'PUT') {
            puts += 1;
            await input.rawBody?.cancel().catch(() => {});
            return unreachable();
          }
          throw new Error(`unexpected ${input.method}`);
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('push:');
    expect(done.error).toContain('github(node, forced):');
    expect(puts).toBe(PUSH_MAX_ATTEMPTS);
    expect(done.phase).toBe('start');
    expect(done.attempt).toBe(PUSH_MAX_ATTEMPTS);
    expect(done.pushedBytes).toBe(64);
    expect(done.totalBytes).toBe(bytes.byteLength);
  });

  test('退避期间按下停止：不再重试，并清掉目标上的半成品', async () => {
    const nodeId = '66'.repeat(16);
    const bytes = new Uint8Array(128).fill(3);
    const path = tempFile(bytes);
    let puts = 0;
    let deleted = 0;
    let sawFirstFailure!: () => void;
    const firstFailed = new Promise<void>((resolve) => {
      sawFirstFailure = resolve;
    });
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
          return offsetResponse(0);
        }
        if (input.method === 'PUT') {
          puts += 1;
          await input.rawBody?.cancel().catch(() => {});
          sawFirstFailure();
          return unreachable();
        }
        if (input.method === 'DELETE') {
          deleted += 1;
          return new Response('{}', { status: 200 });
        }
        throw new Error(`unexpected ${input.method}`);
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: async (_ms, signal) => {
        await firstFailed;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (signal.aborted) throw new Error('aborted');
      },
    });
    await firstFailed;
    const cancelled = await cancelRemoteUpgradeJob({ nodeId, req: authed(nodeId), forward });
    expect(cancelled.handled).toBe(true);
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('cancelled');
    expect(puts).toBeLessThan(PUSH_MAX_ATTEMPTS);
    expect(deleted).toBeGreaterThan(0);
  }, 8_000);

  test('不支持续传的目标：从零重传，且不问偏移', async () => {
    const nodeId = '77'.repeat(16);
    const bytes = new Uint8Array(96).fill(4);
    const path = tempFile(bytes);
    const sent: number[] = [];
    let offsetQueries = 0;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            offsetQueries += 1;
            return offsetResponse(0);
          }
          if (input.method === 'PUT') {
            const raw = input.rawBody
              ? await new Response(input.rawBody).bytes()
              : new Uint8Array();
            sent.push(raw.byteLength);
            expect(input.query).not.toContain('offset=');
            return sent.length < 3 ? unreachable() : new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(sent).toEqual([96, 96, 96]);
    expect(offsetQueries).toBe(0);
  });

  test('4xx 是确定性失败：一次就收尾，不重试', async () => {
    const nodeId = '88'.repeat(16);
    const path = tempFile(new Uint8Array([1, 2]));
    let puts = 0;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET') return offsetResponse(0);
          if (input.method === 'PUT') {
            puts += 1;
            return new Response(JSON.stringify({ code: 'PACKAGE_SHA256_MISMATCH' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 2 }),
      upgradeCapabilities: RESUME_CAPS,
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(puts).toBe(1);
  });

  test('a second start while a job is running is UPGRADE_IN_PROGRESS', async () => {
    const nodeId = 'dd'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    let releaseDownload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp() {
        return new Response('{}', { status: 200 });
      },
    };
    const first = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => {
        await gate;
        return signed({ path, sha256: 'ff'.repeat(32), bytes: 1 });
      },
    });
    expect(first.ok).toBe(true);
    const second = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'ff'.repeat(32), bytes: 1 }),
    });
    expect(second).toEqual({ ok: false, code: 'UPGRADE_IN_PROGRESS' });
    releaseDownload();
    await waitForRemoteUpgradeJob(nodeId);
  });

  test('push NODE_UNREACHABLE includes the underlying forwarder error', async () => {
    const nodeId = 'dd'.repeat(16);
    const path = tempFile(new Uint8Array([1, 2, 3]));
    let pushes = 0;
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') pushes += 1;
          return new Response(
            JSON.stringify({
              code: 'NODE_UNREACHABLE',
              nodeId,
              error: 'websocket send discarded',
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          );
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 3 }),
      sleep: noSleep,
    });
    expect(started.ok).toBe(true);
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('push: NODE_UNREACHABLE; github(node, forced): unreachable');
    // 旧目标不支持续传：链路断了也只从零重传两次，不无限重来。
    expect(pushes).toBe(LEGACY_PUSH_MAX_ATTEMPTS);
  });

  test('a push that never responds fails with push timeout and frees the node', async () => {
    const nodeId = 'ee'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    let cancelled = false;
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.rawBody) {
            input.rawBody.cancel = (async () => {
              cancelled = true;
            }) as typeof input.rawBody.cancel;
          }
          await new Promise(() => {});
          return new Response('never');
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 1 }),
      timeouts: { pushMs: 50, startMs: 50 },
    });
    expect(started.ok).toBe(true);
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('push: timeout; github(node, forced): unreachable');
    const again = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp() {
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 1 }),
    });
    expect(again.ok).toBe(true);
    await waitForRemoteUpgradeJob(nodeId);
    expect(cancelled).toBe(true);
  });

  test('failed job TTL is measured from failedAt not startedAt', async () => {
    const nodeId = 'ff'.repeat(16);
    let now = Date.parse('2026-09-01T00:00:00.000Z');
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (isReleaseStart(input)) return unreachableRelease();
          throw new Error('should not forward');
        },
      },
      download: async () => {
        now += 9 * 60 * 1000 + 59 * 1000;
        throw new Error('GitHub release tarball HTTP 403');
      },
      now: () => now,
    });
    expect(started.ok).toBe(true);
    await waitForRemoteUpgradeJob(nodeId);
    now += 2000;
    expect(getRemoteUpgradeJob(nodeId, now)?.state).toBe('failed');
    now += 10 * 60 * 1000;
    expect(getRemoteUpgradeJob(nodeId, now)).toBeNull();
  });

  test('cancel aborts an in-flight push, cancels the file stream, and marks cancelled', async () => {
    const nodeId = 'aa'.repeat(16);
    const path = tempFile(new Uint8Array([1, 2, 3, 4]));
    let pushSignal: AbortSignal | undefined;
    let fileCancelled = false;
    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') {
            pushSignal = input.signal;
            if (input.rawBody) {
              const orig = input.rawBody.cancel.bind(input.rawBody);
              input.rawBody.cancel = async (reason?: unknown) => {
                fileCancelled = true;
                return orig(reason);
              };
            }
            await new Promise<never>((_, reject) => {
              const fail = (): void => {
                const err = new Error('UPGRADE_CANCELLED');
                err.name = 'AbortError';
                reject(err);
              };
              if (input.signal?.aborted) {
                fail();
                return;
              }
              input.signal?.addEventListener('abort', fail, { once: true });
            });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 4 }),
    });
    expect(started.ok).toBe(true);
    for (let i = 0; i < 50 && !pushSignal; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(pushSignal).toBeTruthy();
    const cancelled = await cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp() {
          return new Response('{}', { status: 200 });
        },
      },
    });
    expect(cancelled.handled).toBe(true);
    if (cancelled.handled !== true) throw new Error('expected handled');
    expect(cancelled.snapshot.state).toBe('cancelled');
    expect(cancelled.snapshot.error).toBe('UPGRADE_CANCELLED');
    expect(pushSignal?.aborted).toBe(true);
    expect(fileCancelled).toBe(true);
    expect(getRemoteUpgradeJob(nodeId)?.state).toBe('cancelled');
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('cancelled');
  }, 8_000);

  test('推包期间别的节点清扫缓存：租约钉住本任务的整包，不会被删成 ENOENT', async () => {
    const nodeId = 'de'.repeat(16);
    const cacheDir = mkdtempSync(join(tmpdir(), 'vibeterm-job-lease-'));
    tempDirs.push(cacheDir);
    process.env.VIBETERM_RELEASE_CACHE_DIR = cacheDir;
    const bytes = new Uint8Array(64).fill(3);
    const path = join(cacheDir, 'vibeterm-cli-9.9.9.tgz');
    writeFileSync(path, bytes);
    writeFileSync(`${path}.sha256`, `${'aa'.repeat(32)}\n`);
    const swept: string[][] = [];

    const started = startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') {
            // 60 s 版本缓存过期后来了新版本，另一个节点开始升级并按新版本清扫
            const { removed } = await sweepReleaseCache(cacheDir, { keepVersions: ['9.9.10'] });
            swept.push(removed);
            expect(existsSync(path)).toBe(true);
            const raw = input.rawBody ? await new Response(input.rawBody).bytes() : null;
            expect(raw).toEqual(bytes);
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      sleep: noSleep,
    });
    expect(started.ok).toBe(true);

    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(swept).toEqual([[]]);
    // 任务收尾后租约释放，同样的清扫就能把旧包收走
    expect(isReleaseVersionRetained(cacheDir, '9.9.9')).toBe(false);
    const after = await sweepReleaseCache(cacheDir, { keepVersions: ['9.9.10'] });
    expect(after.removed.sort()).toEqual([
      'vibeterm-cli-9.9.9.tgz',
      'vibeterm-cli-9.9.9.tgz.sha256',
    ]);
  });

  test('任务被取消后租约同样释放', async () => {
    const nodeId = 'df'.repeat(16);
    const cacheDir = mkdtempSync(join(tmpdir(), 'vibeterm-job-lease-cancel-'));
    tempDirs.push(cacheDir);
    process.env.VIBETERM_RELEASE_CACHE_DIR = cacheDir;
    const bytes = new Uint8Array(64).fill(4);
    const path = join(cacheDir, 'vibeterm-cli-9.9.9.tgz');
    writeFileSync(path, bytes);
    let releasePush!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });

    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') {
            expect(isReleaseVersionRetained(cacheDir, '9.9.9')).toBe(true);
            releasePush();
            // 挂住上行直到取消把 signal abort 掉，模拟真实转发被打断
            await new Promise<void>((_resolve, rejectPush) => {
              input.signal?.addEventListener('abort', () => rejectPush(new Error('aborted')), {
                once: true,
              });
            });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      sleep: noSleep,
    });
    await gate;

    const cancelled = await cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp() {
          return new Response('{}', { status: 200 });
        },
      },
    });
    expect(cancelled.handled).toBe(true);
    await waitForRemoteUpgradeJob(nodeId);
    expect(isReleaseVersionRetained(cacheDir, '9.9.9')).toBe(false);
  }, 8_000);

  /**
   * 下载中途取消：`.part` 必须先真的存在，再断言被删掉，否则名字挑错了也一样「通过」。
   * 资产名由目标版本决定，两种名字各跑一遍。
   */
  async function cancelDuringDownload(opts: {
    nodeId: string;
    targetCurrentVersion: string;
    assetName: string;
  }): Promise<void> {
    const { nodeId, assetName } = opts;
    const cacheDir = mkdtempSync(join(tmpdir(), 'vibeterm-job-cancel-dl-'));
    tempDirs.push(cacheDir);
    process.env.VIBETERM_RELEASE_CACHE_DIR = cacheDir;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('SHA256SUMS')) {
        const body = `${'ab'.repeat(32)}  vibeterm-cli-9.9.9.tgz\n${'cd'.repeat(32)}  tmex-cli-9.9.9.tgz\n`;
        return new Response(url.endsWith('.sig') ? `${signSums(body)}\n` : body, { status: 200 });
      }
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (signal?.aborted) {
            controller.error(new DOMException('Aborted', 'AbortError'));
            return;
          }
          controller.enqueue(new Uint8Array(16 * 1024).fill(2));
          await new Promise<void>((resolve) => {
            if (!signal) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 15);
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    try {
      const started = startRemoteUpgradeJob({
        nodeId,
        version: '9.9.9',
        req: authed(nodeId),
        forward: {
          async forwardAuthorizedHttp() {
            throw new Error('should not push');
          },
        },
        targetCurrentVersion: opts.targetCurrentVersion,
      });
      expect(started.ok).toBe(true);
      const part = join(cacheDir, `${assetName}.part`);
      for (let i = 0; i < 100 && !existsSync(part); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(part)).toBe(true);
      const cancelled = await cancelRemoteUpgradeJob({
        nodeId,
        req: authed(nodeId),
        forward: {
          async forwardAuthorizedHttp() {
            return new Response('{}', { status: 200 });
          },
        },
      });
      expect(cancelled.handled).toBe(true);
      await waitForRemoteUpgradeJob(nodeId);
      expect(existsSync(part)).toBe(false);
      expect(existsSync(join(cacheDir, assetName))).toBe(false);
      expect(existsSync(join(cacheDir, `${assetName}.sha256`))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test('cancel during download removes the cache .part and never leaves a tarball without sidecar', async () => {
    await cancelDuringDownload({
      nodeId: 'bb'.repeat(16),
      targetCurrentVersion: '2.0.0',
      assetName: 'vibeterm-cli-9.9.9.tgz',
    });
  }, 8_000);

  test('推旧资产时取消同样清掉旧名的 .part', async () => {
    await cancelDuringDownload({
      nodeId: 'b9'.repeat(16),
      targetCurrentVersion: '1.1.40',
      assetName: 'tmex-cli-9.9.9.tgz',
    });
  }, 8_000);

  test('cancel after push but before start DELETEs the staged package on the target', async () => {
    const nodeId = 'cc'.repeat(16);
    const path = tempFile(new Uint8Array([9, 9, 9]));
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        calls.push(`${input.method} ${input.path}`);
        if (input.method === 'PUT') {
          return new Response('{}', { status: 200 });
        }
        if (input.method === 'POST') {
          await gate;
          return new Response('{}', { status: 200 });
        }
        if (input.method === 'DELETE') {
          expect(input.path).toBe('/api/system/upgrade/package');
          expect(input.query).toContain('version=9.9.9');
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'ee'.repeat(32), bytes: 3 }),
    });
    for (let i = 0; i < 50 && !calls.includes('POST /api/system/upgrade'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelPromise = cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).not.toContain('DELETE /api/system/upgrade/package');
    releaseStart();
    const cancelled = await cancelPromise;
    expect(cancelled.handled).toBe(false);
    expect(getRemoteUpgradeJob(nodeId)?.state).toBe('handed-off');
    await waitForRemoteUpgradeJob(nodeId);
  });

  test('cancel of a handed-off job is not handled by the entry job', async () => {
    const nodeId = 'dd'.repeat(16);
    const path = tempFile(new Uint8Array([1]));
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp() {
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'ff'.repeat(32), bytes: 1 }),
    });
    await waitForRemoteUpgradeJob(nodeId);
    const cancelled = await cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward: {
        async forwardAuthorizedHttp() {
          throw new Error('should not be called by job cancel');
        },
      },
    });
    expect(cancelled.handled).toBe(false);
  });

  test('cancel after PUT landed but before ACK DELETEs the staged package', async () => {
    const nodeId = 'ee'.repeat(16);
    const installDir = mkdtempSync(join(tmpdir(), 'vibeterm-job-ack-'));
    tempDirs.push(installDir);
    const install: InstallInfo = {
      installedViaCli: true,
      deployment: 'launchd',
      installDir,
      serviceName: 'vibeterm',
      cliVersion: '1.1.0',
      bunPath: '/usr/bin/bun',
    };
    const target = new UpgradeController({ getInstallInfo: () => install });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    let putLanded = false;
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        if (input.method === 'PUT' && input.path === '/api/system/upgrade/package') {
          const version = new URLSearchParams((input.query ?? '').replace(/^\?/, '')).get(
            'version'
          );
          const digest = new URLSearchParams((input.query ?? '').replace(/^\?/, '')).get('sha256');
          const result = await target.stagePackage(
            version ?? '',
            digest ?? '',
            input.rawBody ?? null
          );
          putLanded = result.ok;
          await new Promise<void>((resolve, reject) => {
            const fail = (): void => {
              const err = new Error('UPGRADE_CANCELLED');
              err.name = 'AbortError';
              reject(err);
            };
            if (input.signal?.aborted) {
              fail();
              return;
            }
            input.signal?.addEventListener('abort', fail, { once: true });
          });
        }
        if (input.method === 'DELETE' && input.path === '/api/system/upgrade/package') {
          const version = new URLSearchParams((input.query ?? '').replace(/^\?/, '')).get(
            'version'
          );
          const removed = await target.removeStagedPackage(version ?? '');
          if (!removed.ok) {
            return new Response(JSON.stringify({ code: 'PACKAGE_NOT_STAGED' }), { status: 404 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
    });
    for (let i = 0; i < 50 && !putLanded; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(putLanded).toBe(true);
    const cancelled = await cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward,
    });
    expect(cancelled.handled).toBe(true);
    await waitForRemoteUpgradeJob(nodeId);
    const stagedDir = join(installDir, 'staging', 'staged');
    const leftover = existsSync(stagedDir) ? readdirSync(stagedDir) : [];
    expect(leftover).toEqual([]);
  }, 8_000);

  test('cancel during staged POST does not abort it; 2xx hands off and is not UPGRADE_CANCELLED', async () => {
    const nodeId = 'a1'.repeat(16);
    const path = tempFile(new Uint8Array([9, 9, 9]));
    let startSignal: AbortSignal | undefined;
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        calls.push(`${input.method} ${input.path}`);
        if (input.method === 'PUT') {
          return new Response('{}', { status: 200 });
        }
        if (input.method === 'POST') {
          startSignal = input.signal;
          await gate;
          return new Response(
            JSON.stringify({
              state: 'downloading',
              targetVersion: '9.9.9',
              error: null,
              startedAt: '2026-09-01T00:00:00.000Z',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        throw new Error(`unexpected ${input.method} ${input.path}`);
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'ee'.repeat(32), bytes: 3 }),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
    });
    for (let i = 0; i < 50 && !calls.includes('POST /api/system/upgrade'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelPromise = cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(startSignal?.aborted).not.toBe(true);
    expect(getRemoteUpgradeJob(nodeId)?.state).toBe('running');
    expect(getRemoteUpgradeJob(nodeId)?.error).not.toBe('UPGRADE_CANCELLED');
    releaseStart();
    const cancelled = await cancelPromise;
    expect(cancelled.handled).toBe(false);
    expect(getRemoteUpgradeJob(nodeId)?.state).toBe('handed-off');
    expect(getRemoteUpgradeJob(nodeId)?.error).not.toBe('UPGRADE_CANCELLED');
  }, 8_000);

  test('cancel during staged POST that fails cleans up as a cancelled job', async () => {
    const nodeId = 'a2'.repeat(16);
    const path = tempFile(new Uint8Array([9, 9, 9]));
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        calls.push(`${input.method} ${input.path}`);
        if (input.method === 'PUT') {
          return new Response('{}', { status: 200 });
        }
        if (input.method === 'POST') {
          await gate;
          return new Response(JSON.stringify({ error: 'PACKAGE_NOT_STAGED' }), { status: 409 });
        }
        if (input.method === 'DELETE' && input.path === '/api/system/upgrade/package') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'ee'.repeat(32), bytes: 3 }),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
    });
    for (let i = 0; i < 50 && !calls.includes('POST /api/system/upgrade'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelPromise = cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).not.toContain('DELETE /api/system/upgrade/package');
    releaseStart();
    const cancelled = await cancelPromise;
    expect(cancelled.handled).toBe(true);
    if (cancelled.handled !== true) throw new Error('expected handled');
    expect(cancelled.snapshot.state).toBe('cancelled');
    expect(cancelled.snapshot.error).toBe('UPGRADE_CANCELLED');
    expect(calls).toContain('DELETE /api/system/upgrade/package');
  }, 8_000);

  test('cancelling a remote job does not abort a shared local download', async () => {
    const nodeId = 'b1'.repeat(16);
    const version = '3.3.3';
    const cacheDir = mkdtempSync(join(tmpdir(), 'vibeterm-job-share-dl-'));
    tempDirs.push(cacheDir);
    process.env.VIBETERM_RELEASE_CACHE_DIR = cacheDir;
    const tarball = new Uint8Array([4, 5, 6, 7, 8]);
    const hex = createHash('sha256').update(tarball).digest('hex');
    const tarballRequests: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('SHA256SUMS')) {
        const body = `${hex}  vibeterm-cli-${version}.tgz\n`;
        return new Response(url.endsWith('.sig') ? `${signSums(body)}\n` : body, { status: 200 });
      }
      if (
        new Headers(init?.headers).has('range') ||
        (init?.method ?? 'GET').toUpperCase() === 'HEAD'
      ) {
        return rangeTarballResponse(tarball, init);
      }
      tarballRequests.push(url);
      const signal = init?.signal;
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (signal?.aborted) {
            controller.error(new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (offset >= tarball.byteLength) {
            controller.close();
            return;
          }
          controller.enqueue(tarball.subarray(offset, offset + 1));
          offset += 1;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 20);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    try {
      const local = downloadVerifiedRelease(version, { cacheDir });
      const part = join(cacheDir, `vibeterm-cli-${version}.tgz.part`);
      for (let i = 0; i < 50 && !existsSync(part); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // 目标版本 ≥2.0.0 才和本地这次下载挑同一份资产，否则各下各的，也就谈不上「共享」。
      const started = startRemoteUpgradeJob({
        nodeId,
        version,
        req: authed(nodeId),
        forward: {
          async forwardAuthorizedHttp() {
            return new Response('{}', { status: 200 });
          },
        },
        targetCurrentVersion: '2.0.0',
      });
      expect(started.ok).toBe(true);
      const cancelled = await cancelRemoteUpgradeJob({
        nodeId,
        req: authed(nodeId),
        forward: {
          async forwardAuthorizedHttp() {
            return new Response('{}', { status: 200 });
          },
        },
      });
      expect(cancelled.handled).toBe(true);
      const result = await local;
      expect(result.sha256).toBe(hex);
      expect(existsSync(join(cacheDir, `vibeterm-cli-${version}.tgz`))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 8_000);

  test('cancel after push on a 1.1.11 target is unsupported and keeps the job running', async () => {
    const nodeId = 'c1'.repeat(16);
    const path = tempFile(new Uint8Array([1, 2, 3]));
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.path.endsWith('/package/manifest')) return manifestAccepted();
        calls.push(`${input.method} ${input.path}`);
        if (input.method === 'PUT') {
          return new Response('{}', { status: 200 });
        }
        if (input.method === 'POST') {
          await gate;
          return new Response('{}', { status: 200 });
        }
        return new Response('gone', { status: 404 });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: 3 }),
      upgradeCapabilities: ['staged-package'],
    });
    for (let i = 0; i < 50 && !calls.includes('POST /api/system/upgrade'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelled = await cancelRemoteUpgradeJob({
      nodeId,
      req: authed(nodeId),
      forward,
    });
    expect(cancelled).toEqual({ handled: 'unsupported' });
    expect(getRemoteUpgradeJob(nodeId)?.state).toBe('running');
    expect(getRemoteUpgradeJob(nodeId)?.error).not.toBe('UPGRADE_CANCELLED');
    releaseStart();
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
  }, 8_000);
});

describe('RemoteUpgradeJob 签名清单', () => {
  test('推字节之前先 POST 清单，带的是入口验过签的 SHA256SUMS', async () => {
    const nodeId = 'c1'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.rawBody) await new Response(input.rawBody).bytes();
        calls.push({ method: input.method, path: input.path, body: input.body });
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/system/upgrade/package/manifest',
      'PUT /api/system/upgrade/package',
      'POST /api/system/upgrade',
    ]);
    const manifest = calls[0]?.body as { version: string; sums: string; sig: string };
    expect(manifest.version).toBe('9.9.9');
    expect(manifest.sums).toBe(signedSumsFor('9.9.9', sha256).sums);
    expect(manifest.sig.startsWith('tmex-release-sig v1 ')).toBe(true);
  });

  test('老节点没有清单接口（404）：照旧推包，不中断', async () => {
    const nodeId = 'c2'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (input.rawBody) await new Response(input.rawBody).bytes();
        calls.push(`${input.method} ${input.path}`);
        if (input.path.endsWith('/package/manifest')) {
          return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls).toEqual([
      'POST /api/system/upgrade/package/manifest',
      'PUT /api/system/upgrade/package',
      'POST /api/system/upgrade',
    ]);
  });

  test('目标拒绝清单：作业失败，一个字节都不推', async () => {
    const nodeId = 'c3'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (isReleaseStart(input)) return unreachableRelease();
        calls.push(`${input.method} ${input.path}`);
        return new Response(JSON.stringify({ code: 'RELEASE_SIGNATURE_INVALID' }), { status: 400 });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => signed({ path, sha256: 'ab'.repeat(32), bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('push:');
    expect(done.error).toContain('RELEASE_SIGNATURE_INVALID');
    expect(done.error).toContain('github(node, forced): unreachable');
    expect(calls).toEqual(['POST /api/system/upgrade/package/manifest']);
  });

  test('没有签名的发行包一律不推给节点', async () => {
    const nodeId = 'c4'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const calls: string[] = [];
    const forward: AuthorizedUpgradeForward = {
      async forwardAuthorizedHttp(_req, input) {
        if (isReleaseStart(input)) return unreachableRelease();
        calls.push(`${input.method} ${input.path}`);
        return new Response('{}', { status: 200 });
      },
    };
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      forward,
      download: async () => ({
        path,
        sha256: 'ab'.repeat(32),
        bytes: bytes.byteLength,
        sums: sumsTextFor('9.9.9', 'ab'.repeat(32)),
        sig: null,
      }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('RELEASE_UNSIGNED');
    expect(done.error).toContain('push:');
    expect(done.error).toContain('github(node, forced): unreachable');
    expect(calls).toEqual([]);
  });
});

const SPEED_CAPS = ['staged-package', 'upgrade-cancel', 'release-speed-probe'];

describe('RemoteUpgradeJob delivery tree', () => {
  test('node GitHub fast: hands off once the node is executing, without pushing', async () => {
    const nodeId = 'd1'.repeat(16);
    const bodies: unknown[] = [];
    let polls = 0;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: SPEED_CAPS,
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.method === 'POST') bodies.push(input.body);
          else polls += 1;
          return nodeStatus(polls >= 2 ? 'executing' : 'downloading');
        },
      },
      sleep: noSleep,
      download: async () => {
        throw new Error('entry must not download when node GitHub is fast');
      },
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('node-github');
    expect(polls).toBe(2);
    expect(bodies).toEqual([{ version: '9.9.9', source: 'release', requireFastSource: true }]);
  });

  test('node GitHub slow → push succeeds', async () => {
    const nodeId = 'd2'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const bodies: unknown[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: SPEED_CAPS,
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'POST' && input.path === '/api/system/upgrade') {
            bodies.push(input.body);
            const source = (input.body as { source?: string } | undefined)?.source;
            if (source === 'release') {
              return new Response(
                JSON.stringify({
                  code: 'RELEASE_SLOW',
                  verdict: 'slow',
                  elapsedMs: 3000,
                  bytes: 12 * 1024,
                }),
                { status: 409, headers: { 'content-type': 'application/json' } }
              );
            }
            return new Response('{}', { status: 200 });
          }
          if (input.method === 'PUT') return new Response('{}', { status: 200 });
          if (input.method === 'GET') return offsetResponse(0);
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('push');
    expect(bodies[0]).toEqual({ version: '9.9.9', source: 'release', requireFastSource: true });
    expect(bodies.at(-1)).toEqual({ version: '9.9.9', source: 'staged', sha256 });
  });

  test('push fails → forced node GitHub succeeds', async () => {
    const nodeId = 'd3'.repeat(16);
    const bodies: unknown[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.method === 'POST' && input.path === '/api/system/upgrade') {
            bodies.push(input.body);
            return new Response('{}', { status: 200 });
          }
          throw new Error('should not push');
        },
      },
      download: async () => {
        throw new Error('fetch failed');
      },
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('node-github-forced');
    expect(bodies).toEqual([{ version: '9.9.9', source: 'release', requireFastSource: false }]);
  });

  test('all channels fail with aggregated error', async () => {
    const nodeId = 'd4'.repeat(16);
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: SPEED_CAPS,
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.method === 'POST' && input.path === '/api/system/upgrade') {
            const requireFast = (input.body as { requireFastSource?: boolean }).requireFastSource;
            if (requireFast) {
              return new Response(
                JSON.stringify({
                  code: 'RELEASE_SLOW',
                  verdict: 'slow',
                  elapsedMs: 3000,
                  bytes: 12 * 1024,
                }),
                { status: 409, headers: { 'content-type': 'application/json' } }
              );
            }
            return new Response('fetch failed', { status: 502 });
          }
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          await new Promise(() => {});
          return new Response('never');
        },
      },
      download: async () => {
        throw new Error('GitHub release tarball HTTP 403');
      },
      timeouts: { pushMs: 20, startMs: 50 },
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe(
      'github(node): slow 12KB/3s; push: fetch failed; github(node, forced): fetch failed'
    );
  });

  test('GET snapshot exposes channel while pushing', async () => {
    const nodeId = 'd5'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    let releasePush!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel', 'staged-package-resume'],
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET') return offsetResponse(0);
          if (input.method === 'PUT') {
            await gate;
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
    });
    for (let i = 0; i < 50; i += 1) {
      const snap = getRemoteUpgradeJob(nodeId);
      if (snap?.phase === 'push') {
        expect(snap.channel).toBe('push');
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(getRemoteUpgradeJob(nodeId)?.phase).toBe('push');
    releasePush();
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
  });

  test('staged PUT ok → start POST 500 → forced node GitHub', async () => {
    const nodeId = 'd6'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const bodies: unknown[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') return new Response('{}', { status: 200 });
          if (input.method === 'GET') return offsetResponse(0);
          if (input.method === 'POST' && input.path === '/api/system/upgrade') {
            bodies.push(input.body);
            const source = (input.body as { source?: string } | undefined)?.source;
            if (source === 'staged') {
              return new Response(JSON.stringify({ error: 'boom' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response('{}', { status: 200 });
          }
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('node-github-forced');
    expect(bodies).toEqual([
      { version: '9.9.9', source: 'staged', sha256 },
      { version: '9.9.9', source: 'release', requireFastSource: false },
    ]);
  });

  test('start 409 UPGRADE_IN_PROGRESS → no second start, job hands off', async () => {
    const nodeId = 'd7'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const bodies: unknown[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') return new Response('{}', { status: 200 });
          if (input.method === 'GET') return offsetResponse(0);
          if (input.method === 'POST' && input.path === '/api/system/upgrade') {
            bodies.push(input.body);
            const source = (input.body as { source?: string } | undefined)?.source;
            if (source === 'staged') {
              return new Response(JSON.stringify({ code: 'UPGRADE_IN_PROGRESS' }), {
                status: 409,
                headers: { 'content-type': 'application/json' },
              });
            }
            throw new Error('forced start must not run');
          }
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('push');
    expect(bodies).toEqual([{ version: '9.9.9', source: 'staged', sha256 }]);
  });

  test('start timeout but GET shows executing → handed off', async () => {
    const nodeId = 'd8'.repeat(16);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const path = tempFile(bytes);
    const sha256 = 'ab'.repeat(32);
    const bodies: unknown[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: ['staged-package', 'upgrade-cancel'],
      timeouts: { startMs: 40 },
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'PUT') return new Response('{}', { status: 200 });
          if (input.method === 'GET' && input.path === '/api/system/upgrade') {
            return new Response(
              JSON.stringify({
                state: 'executing',
                targetVersion: '9.9.9',
                error: null,
                startedAt: '2026-09-01T00:00:00.000Z',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (input.method === 'GET') return offsetResponse(0);
          if (input.method === 'POST' && input.path === '/api/system/upgrade') {
            bodies.push(input.body);
            const source = (input.body as { source?: string } | undefined)?.source;
            if (source === 'staged') {
              await new Promise(() => {});
              return new Response('never');
            }
            throw new Error('forced start must not run');
          }
          throw new Error(`unexpected ${input.method} ${input.path}`);
        },
      },
      download: async () => signed({ path, sha256, bytes: bytes.byteLength }),
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('push');
    expect(bodies).toEqual([{ version: '9.9.9', source: 'staged', sha256 }]);
  });
});

function nodeStatus(state: string, error: string | null = null): Response {
  const targetVersion = state === 'idle' ? null : '9.9.9';
  return Response.json({ state, targetVersion, error, startedAt: '2026-09-01T00:00:00.000Z' });
}

/** 门控自拉一律被接受；`status` 决定之后每次轮询看到什么。 */
function startSelfDownload(
  nodeId: string,
  status: (poll: number) => Response,
  opts: Partial<Parameters<typeof startRemoteUpgradeJob>[0]> & {
    respond?: (call: string) => Response | Promise<Response> | null;
  } = {}
): { calls: string[]; forward: AuthorizedUpgradeForward } {
  const { respond, ...jobOpts } = opts;
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const tarball = tempFile(bytes);
  const calls: string[] = [];
  let polls = 0;
  const forward: AuthorizedUpgradeForward = {
    async forwardAuthorizedHttp(_req, input) {
      if (input.method === 'GET' && input.path === '/api/system/upgrade') {
        polls += 1;
        return status(polls);
      }
      const body = input.body as { source?: string; requireFastSource?: boolean } | undefined;
      const mode = body?.requireFastSource === false ? 'forced' : body?.source;
      const path = input.path.replace('/api/system/', '');
      const call = [input.method, path, mode].filter(Boolean).join(' ');
      calls.push(call);
      const custom = await respond?.(call);
      if (custom) return custom;
      if (input.path.endsWith('/package/manifest')) return manifestAccepted();
      if (input.method === 'GET') return offsetResponse(0);
      await input.rawBody?.cancel().catch(() => {});
      return new Response('{}', { status: 200 });
    },
  };
  startRemoteUpgradeJob({
    nodeId,
    version: '9.9.9',
    req: authed(nodeId),
    upgradeCapabilities: SPEED_CAPS,
    forward,
    download: async () =>
      signed({ path: tarball, sha256: 'ab'.repeat(32), bytes: bytes.byteLength }),
    sleep: noSleep,
    ...jobOpts,
  });
  return { calls, forward };
}

describe('RemoteUpgradeJob self download watch', () => {
  const socketClosed = 'The socket connection was closed unexpectedly';

  test('self download fails after hand-off → push succeeds', async () => {
    const nodeId = 'e1'.repeat(16);
    const { calls } = startSelfDownload(nodeId, (poll) =>
      poll === 1 ? nodeStatus('downloading') : nodeStatus('idle', socketClosed)
    );
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('push');
    expect(calls).toEqual([
      'POST upgrade release',
      'POST upgrade/package/manifest',
      'PUT upgrade/package',
      'POST upgrade staged',
    ]);
  });

  test('push fails too → aggregated error names every channel', async () => {
    const nodeId = 'e2'.repeat(16);
    startSelfDownload(nodeId, () => nodeStatus('idle', 'ETIMEDOUT: Unable to connect'), {
      download: async () => {
        throw new Error('GitHub release tarball HTTP 403');
      },
      respond: (call) =>
        call.endsWith(' forced') ? new Response('fetch failed', { status: 502 }) : null,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toBe(
      'github(node): ETIMEDOUT: Unable to connect; push: fetch failed; github(node, forced): fetch failed'
    );
  });

  test('restart into the new version, a node-side cancel and 401 all hand off without push', async () => {
    const endings: Array<() => Response> = [
      () => nodeStatus('idle'),
      () => nodeStatus('idle', 'UPGRADE_CANCELLED'),
      popRequired,
    ];
    for (const [index, ending] of endings.entries()) {
      const nodeId = `e${index + 3}`.repeat(16);
      const { calls } = startSelfDownload(nodeId, (poll) => {
        if (poll === 1) return nodeStatus('downloading');
        if (poll === 2) throw new Error('NODE_UNREACHABLE');
        return ending();
      });
      const done = await waitForRemoteUpgradeJob(nodeId);
      expect(done.state).toBe('handed-off');
      expect(calls).toEqual(['POST upgrade release']);
    }
  });

  test('installer that exits before the first poll is not pushed again', async () => {
    const nodeId = 'a1'.repeat(16);
    const { calls } = startSelfDownload(nodeId, () =>
      Response.json({
        state: 'idle',
        targetVersion: '9.9.9',
        error: 'upgrade process exited early (code 1)',
        startedAt: '2026-09-01T00:00:00.000Z',
      })
    );
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls).toEqual(['POST upgrade release']);
  });

  test('push failure stays unpublished until the forced step ends', async () => {
    const nodeId = 'a2'.repeat(16);
    const forced = Promise.withResolvers<Response>();
    const { calls, forward } = startSelfDownload(nodeId, () => nodeStatus('idle', socketClosed), {
      download: async () => {
        throw new Error('GitHub release tarball HTTP 403');
      },
      respond: (call) => (call.endsWith(' forced') ? forced.promise : null),
    });
    while (!calls.includes('POST upgrade forced')) await Bun.sleep(1);
    expect(getRemoteUpgradeJob(nodeId)).toMatchObject({
      state: 'running',
      channel: 'node-github-forced',
      error: null,
    });
    expect(
      startRemoteUpgradeJob({ nodeId, version: '9.9.9', req: authed(nodeId), forward })
    ).toEqual({ ok: false, code: 'UPGRADE_IN_PROGRESS' });
    forced.resolve(new Response('fetch failed', { status: 502 }));
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('push: fetch failed; github(node, forced): fetch failed');
  });

  for (const step of ['release', 'forced'] as const) {
    test(`cancel during the ${step} POST waits for acceptance`, async () => {
      for (const accepted of [true, false]) {
        const nodeId = `${step === 'release' ? 'b' : 'c'}${accepted ? 1 : 2}`.repeat(16);
        const reply = Promise.withResolvers<Response>();
        const { calls, forward } = startSelfDownload(nodeId, () => nodeStatus('downloading'), {
          upgradeCapabilities:
            step === 'release' ? SPEED_CAPS : ['staged-package', 'upgrade-cancel'],
          respond: (call) => {
            if (call === `POST upgrade ${step}`) return reply.promise;
            return call === 'POST upgrade staged' ? new Response('boom', { status: 500 }) : null;
          },
        });
        while (!calls.includes(`POST upgrade ${step}`)) await Bun.sleep(1);
        const before = calls.length;
        const cancelling = cancelRemoteUpgradeJob({ nodeId, req: authed(nodeId), forward });
        await Bun.sleep(2);
        expect(getRemoteUpgradeJob(nodeId)?.state).toBe('running');
        reply.resolve(
          accepted
            ? nodeStatus('downloading')
            : Response.json({ code: 'RELEASE_SLOW', bytes: 1, elapsedMs: 3000 }, { status: 409 })
        );
        const cancelled = await cancelling;
        const done = await waitForRemoteUpgradeJob(nodeId);
        expect(cancelled.handled).toBe(!accepted);
        expect(done.state).toBe(accepted ? 'handed-off' : 'cancelled');
        expect(calls.slice(before)).toEqual(accepted ? [] : ['DELETE upgrade/package']);
      }
    });
  }

  test('stalled download is stopped on the node, then pushed', async () => {
    const nodeId = 'e6'.repeat(16);
    let clock = 0;
    const { calls } = startSelfDownload(nodeId, () => nodeStatus('downloading'), {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      timeouts: { downloadMs: 10_000 },
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(done.channel).toBe('push');
    expect(calls.slice(0, 2)).toEqual(['POST upgrade release', 'DELETE upgrade']);
    expect(calls.at(-1)).toBe('POST upgrade staged');
  });

  test('stall limit does not push when the node is unreachable or already committed', async () => {
    const cases: Array<{ status: () => Response; calls: string[] }> = [
      { status: unreachable, calls: ['POST upgrade release'] },
      {
        status: () => nodeStatus('downloading'),
        calls: ['POST upgrade release', 'DELETE upgrade'],
      },
    ];
    for (const [index, item] of cases.entries()) {
      const nodeId = `e${index + 7}`.repeat(16);
      let clock = 0;
      const { calls } = startSelfDownload(nodeId, item.status, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        timeouts: { downloadMs: 10_000 },
        respond: (call) =>
          call === 'DELETE upgrade'
            ? Response.json({ code: 'UPGRADE_NOT_CANCELLABLE' }, { status: 409 })
            : null,
      });
      const done = await waitForRemoteUpgradeJob(nodeId);
      expect(done.state).toBe('handed-off');
      expect(calls).toEqual(item.calls);
    }
  });

  test('cancel during watch leaves the cancel to the node and never pushes', async () => {
    const nodeId = 'e9'.repeat(16);
    const { calls, forward } = startSelfDownload(nodeId, () => nodeStatus('downloading'), {
      sleep: () => Bun.sleep(1),
    });
    while (getRemoteUpgradeJob(nodeId)?.phase !== 'download') await Bun.sleep(1);
    const cancelled = await cancelRemoteUpgradeJob({ nodeId, req: authed(nodeId), forward });
    expect(cancelled).toEqual({ handled: false });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(calls).toEqual(['POST upgrade release']);
  });
});

const RANGED_CAPS = [
  'staged-package',
  'upgrade-cancel',
  'staged-package-resume',
  'staged-package-ranged',
];

type RangePair = [number, number];

function mergePairs(pairs: RangePair[]): RangePair[] {
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  const out: RangePair[] = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

function coveredPairs(pairs: RangePair[]): number {
  return mergePairs(pairs).reduce((sum, [start, end]) => sum + (end - start), 0);
}

function queryParams(query?: string): URLSearchParams {
  return new URLSearchParams((query ?? '').replace(/^\?/, ''));
}

describe('RemoteUpgradeJob ranged push', () => {
  test('advertised staged-package-ranged：多流 PUT 带 length/total，进度单调', async () => {
    const nodeId = 'c1'.repeat(16);
    const bytes = new Uint8Array(32).map((_, i) => i + 1);
    const path = tempFile(bytes);
    const puts: Array<{ query: string; sent: number }> = [];
    const observed: number[] = [];
    let inflight = 0;
    let maxInflight = 0;
    const landed: RangePair[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
      origLog.apply(console, args);
    };
    try {
      startRemoteUpgradeJob({
        nodeId,
        version: '9.9.9',
        req: authed(nodeId),
        upgradeCapabilities: RANGED_CAPS,
        pushStreams: 4,
        pushChunkBytes: 8,
        forward: {
          async forwardAuthorizedHttp(_req, input) {
            if (input.path.endsWith('/package/manifest')) return manifestAccepted();
            if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
              const received = coveredPairs(landed);
              return new Response(
                JSON.stringify({
                  receivedBytes: received,
                  complete: received >= bytes.byteLength,
                  ranges: mergePairs(landed),
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (input.method === 'PUT') {
              inflight += 1;
              maxInflight = Math.max(maxInflight, inflight);
              const raw = input.rawBody
                ? await new Response(input.rawBody).bytes()
                : new Uint8Array();
              const q = queryParams(input.query);
              puts.push({ query: input.query ?? '', sent: raw.byteLength });
              const offset = Number(q.get('offset') ?? 0);
              landed.push([offset, offset + raw.byteLength]);
              input.onProgress?.(raw.byteLength);
              observed.push(getRemoteUpgradeJob(nodeId)?.pushedBytes ?? -1);
              await Bun.sleep(8);
              inflight -= 1;
              return new Response('{}', { status: 200 });
            }
            return new Response('{}', { status: 200 });
          },
        },
        download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
        sleep: noSleep,
      });
      const done = await waitForRemoteUpgradeJob(nodeId);
      expect(done.state).toBe('handed-off');
      expect(puts.length).toBeGreaterThan(1);
      for (const put of puts) {
        expect(put.query).toContain('offset=');
        expect(put.query).toContain('length=');
        expect(put.query).toContain('total=32');
      }
      expect(maxInflight).toBeGreaterThan(1);
      for (let i = 1; i < observed.length; i += 1) {
        expect(observed[i] as number).toBeGreaterThanOrEqual(observed[i - 1] as number);
      }
      expect(done.pushedBytes).toBe(bytes.byteLength);
      expect(logs.some((line) => /\[upgrade\] push node=.*streams=4 bytes=32 ms=/.test(line))).toBe(
        true
      );
    } finally {
      console.log = origLog;
    }
  });

  test('旧节点无 ranged 能力：单流追加，查询串不含 length/total', async () => {
    const nodeId = 'c2'.repeat(16);
    const bytes = new Uint8Array(24).fill(4);
    const path = tempFile(bytes);
    const queries: string[] = [];
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: RESUME_CAPS,
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET') return offsetResponse(0);
          if (input.method === 'PUT') {
            queries.push(input.query ?? '');
            await input.rawBody?.cancel().catch(() => {});
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain('length=');
    expect(queries[0]).not.toContain('total=');
    expect(queries[0]).not.toContain('offset=');
  });

  test('链路中断后按 ranges[] 续传，只补缺口', async () => {
    const nodeId = 'c3'.repeat(16);
    const bytes = new Uint8Array(32).fill(8);
    const path = tempFile(bytes);
    const puts: Array<{ query: string; sent: number }> = [];
    const landed: RangePair[] = [];
    let drops = 1;
    startRemoteUpgradeJob({
      nodeId,
      version: '9.9.9',
      req: authed(nodeId),
      upgradeCapabilities: RANGED_CAPS,
      pushStreams: 4,
      pushChunkBytes: 8,
      forward: {
        async forwardAuthorizedHttp(_req, input) {
          if (input.path.endsWith('/package/manifest')) return manifestAccepted();
          if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
            const received = coveredPairs(landed);
            return new Response(
              JSON.stringify({
                receivedBytes: received,
                complete: received >= bytes.byteLength,
                ranges: mergePairs(landed),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (input.method === 'PUT') {
            const raw = input.rawBody
              ? await new Response(input.rawBody).bytes()
              : new Uint8Array();
            const q = queryParams(input.query);
            const offset = Number(q.get('offset') ?? 0);
            puts.push({ query: input.query ?? '', sent: raw.byteLength });
            if (offset === 8 && drops > 0) {
              drops -= 1;
              return unreachable();
            }
            landed.push([offset, offset + raw.byteLength]);
            return new Response('{}', { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      },
      download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
      sleep: noSleep,
    });
    const done = await waitForRemoteUpgradeJob(nodeId);
    expect(done.state).toBe('handed-off');
    expect(puts.length).toBeGreaterThan(4);
    const successful = puts.slice(1);
    const offsets = successful.map((p) => Number(queryParams(p.query).get('offset') ?? 0));
    expect(new Set(offsets).size).toBeGreaterThan(1);
    expect(coveredPairs(landed)).toBe(bytes.byteLength);
  });

  test('PUT 401 with several ranged lanes aborts the others without unhandled rejection', async () => {
    const nodeId = 'f8'.repeat(16);
    const bytes = new Uint8Array(32).fill(7);
    const path = tempFile(bytes);
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    let authSent = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      startRemoteUpgradeJob({
        nodeId,
        version: '9.9.9',
        req: authed(nodeId),
        upgradeCapabilities: RANGED_CAPS,
        pushStreams: 4,
        pushChunkBytes: 8,
        forward: {
          async forwardAuthorizedHttp(_req, input) {
            calls.push(`${input.method} ${input.path}`);
            if (input.path.endsWith('/package/manifest')) return manifestAccepted();
            if (input.method === 'GET' && input.path === '/api/system/upgrade/package') {
              return offsetResponse(0);
            }
            if (input.method === 'PUT') {
              if (input.signal) signals.push(input.signal);
              if (!authSent) {
                authSent = true;
                await input.rawBody?.cancel().catch(() => {});
                return popRequired();
              }
              await new Promise<never>((_, reject) => {
                const fail = (): void => {
                  void input.rawBody?.cancel().catch(() => {});
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                };
                if (input.signal?.aborted) {
                  fail();
                  return;
                }
                input.signal?.addEventListener('abort', fail, { once: true });
              });
            }
            throw new Error(`unexpected ${input.method} ${input.path}`);
          },
        },
        download: async () => signed({ path, sha256: 'aa'.repeat(32), bytes: bytes.byteLength }),
        sleep: noSleep,
      });
      const done = await waitForRemoteUpgradeJob(nodeId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(done.state).toBe('failed');
      expect(done.error).toBe('auth: POP_REQUIRED');
      expect(calls.filter((c) => c.startsWith('POST /api/system/upgrade')).length).toBe(1);
      expect(calls.some((c) => c === 'PUT /api/system/upgrade/package')).toBe(true);
      expect(signals.length).toBeGreaterThan(1);
      expect(signals.slice(1).every((s) => s.aborted)).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 8_000);
});
