import type { StartUpgradeRequest, UpgradeStatus } from '@vibeterm/shared';
import { isGetOrHeadMethod } from '@vibeterm/shared/http';
import { t } from '../i18n';
import { isPeerRequest } from '../mesh/client-source';
import { MESH_VIA_SELF, getMeshRequestContext } from '../mesh/mesh-deps';
import { requestDispatchContext } from '../mesh/types';
import { getAccessAddressesAsync } from '../system/access-addresses';
import { MANAGED_EXTERNALLY, getSystemInfo, isManagedExternally } from '../system/info-public';
import { awaitRelayEntryProbe, relayEntryAccessUrl } from '../system/relay-entry';
import { STAGED_PACKAGE_MAX_BYTES } from '../system/upgrade-limits';
import { json } from './http';
import { handleSystemFacts } from './system-facts';

// 构建期 define：managed compile 为 true，使自更新模块落入死分支并被剔除。
declare const VIBETERM_MANAGED_BUILD: boolean | undefined;

function isManagedBuild(): boolean {
  return typeof VIBETERM_MANAGED_BUILD !== 'undefined' && VIBETERM_MANAGED_BUILD === true;
}

function managedExternallyResponse(status = 403): Response {
  return json(
    {
      error: MANAGED_EXTERNALLY,
      managed: true,
      canSelfUpdate: false,
    },
    status
  );
}

function isManaged(): boolean {
  return isManagedBuild() || isManagedExternally();
}

export function handleSystemApiRequest(
  req: Request,
  path: string
): Response | Promise<Response> | undefined {
  if (path === '/api/system/info' && req.method === 'GET') {
    return json({
      ...getSystemInfo(),
      upgradeCapabilities: [
        'staged-package',
        'upgrade-cancel',
        'uninstall',
        'staged-package-resume',
        'signed-package',
        'release-speed-probe',
        'staged-package-ranged',
      ],
    });
  }

  if (path === '/api/system/facts' && req.method === 'GET') {
    return handleSystemFacts();
  }

  if (path === '/api/system/overview' && req.method === 'GET') {
    return handleOverviewOpen();
  }

  if (path === '/api/system/addresses' && req.method === 'GET') {
    return handleAccessAddresses();
  }

  const upgrade = handleUpgradeApiRequest(req, path);
  if (upgrade !== undefined) return upgrade;

  return handleUninstallApiRequest(req, path);
}

async function handleOverviewOpen(): Promise<Response> {
  const { handleSystemOverview } = await import('./system-overview');
  return handleSystemOverview();
}

async function handleAccessAddresses(): Promise<Response> {
  return json(
    await getAccessAddressesAsync({
      relayAccessUrl: relayEntryAccessUrl,
      awaitRelayProbe: awaitRelayEntryProbe,
    })
  );
}

function handleUpgradeApiRequest(
  req: Request,
  path: string
): Response | Promise<Response> | undefined {
  if (path === '/api/system/update-check') {
    if (req.method !== 'GET') return undefined;
    if (isManaged()) return managedExternallyResponse();
    return handleUpdateCheckOpen();
  }
  if (path === '/api/system/upgrade') return dispatchUpgradeCollection(req);
  if (path === '/api/system/upgrade/package') return dispatchUpgradePackage(req);
  if (path === '/api/system/upgrade/package/manifest') {
    if (req.method !== 'POST') return undefined;
    if (isManaged()) return managedExternallyResponse();
    return handleStagePackageManifestOpen(req);
  }
  return undefined;
}

function dispatchUpgradeCollection(req: Request): Response | Promise<Response> | undefined {
  if (req.method === 'GET') {
    if (isManaged()) return managedExternallyResponse();
    return handleUpgradeStatusOpen();
  }
  if (req.method === 'POST') {
    if (isManaged()) return managedExternallyResponse();
    return handleStartUpgradeOpen(req);
  }
  if (req.method === 'DELETE') {
    if (isManaged()) return managedExternallyResponse();
    return handleCancelUpgradeOpen();
  }
  return undefined;
}

function dispatchUpgradePackage(req: Request): Response | Promise<Response> | undefined {
  if (req.method === 'PUT') {
    if (isManaged()) return managedExternallyResponse();
    return handleStagePackageOpen(req);
  }
  if (isGetOrHeadMethod(req.method)) {
    if (isManaged()) return managedExternallyResponse();
    return handleStagedPackageStatusOpen(req);
  }
  if (req.method === 'DELETE') {
    if (isManaged()) return managedExternallyResponse();
    return handleDeleteStagedPackageOpen(req);
  }
  return undefined;
}

function handleUninstallApiRequest(
  req: Request,
  path: string
): Response | Promise<Response> | undefined {
  if (path !== '/api/system/uninstall') return undefined;
  if (req.method === 'GET') return handleUninstallStatusOpen(req);
  if (req.method === 'POST') {
    if (!requestIsStagedAuthenticated(req)) {
      return json({ code: 'UNAUTHORIZED' }, 401);
    }
    if (isManaged()) {
      return json({ code: 'UNINSTALL_NOT_ALLOWED', reason: 'managed' }, 409);
    }
    return handleStartUninstallOpen(req);
  }
  return undefined;
}

async function handleUpdateCheckOpen(): Promise<Response> {
  // 仅开源路径：动态加载，managed build 的死分支不编入 update-check。
  try {
    const { checkForUpdate } = await import('../system/update-check');
    return json(await checkForUpdate());
  } catch {
    return json({ error: t('apiError.updateCheckFailed') }, 502);
  }
}

async function handleUpgradeStatusOpen(): Promise<Response> {
  const { readLocalUpgradeStatus } = await import('../system/upgrade-service');
  return json(await readLocalUpgradeStatus());
}

export const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export function isReleaseVersion(value: string): boolean {
  return RELEASE_VERSION_PATTERN.test(value);
}

function requestIsStagedAuthenticated(req: Request): boolean {
  const dispatch = requestDispatchContext.get(req);
  if (dispatch) {
    if (dispatch.viaNodeId !== MESH_VIA_SELF) return true;
    if (dispatch.uid) return true;
  }
  const ctx = getMeshRequestContext(req);
  return Boolean(ctx.sid && ctx.uid);
}

/**
 * 请求是不是别的节点转发进来的。远程发起的升级不享受「老版本免签」——入口被攻陷时，
 * 先降级到没有验签的旧版本、再往那个版本推任意代码是一条完整的提权链。
 */
function requestIsRemotelyInitiated(req: Request): boolean {
  const dispatch = requestDispatchContext.get(req);
  if (dispatch && dispatch.viaNodeId !== MESH_VIA_SELF) return true;
  return isPeerRequest(req);
}

function stagedRequiresAuth(): Response {
  return json({ code: 'UPGRADE_NOT_ALLOWED', reason: 'staged_requires_auth' }, 403);
}

type StartUpgradeParsed =
  | { error: Response }
  | {
      version: string;
      source: 'release' | 'staged';
      sha256?: string;
      requireFastSource?: boolean;
    };

async function parseStartUpgradeRequest(req: Request): Promise<StartUpgradeParsed> {
  let version = '';
  let source: 'release' | 'staged' = 'release';
  let sha256: string | undefined;
  let requireFastSource: boolean | undefined;
  try {
    const body = (await req.json()) as StartUpgradeRequest;
    version = (body?.version ?? '').trim();
    if (body?.source !== undefined && body.source !== 'staged' && body.source !== 'release') {
      return { error: json({ error: t('apiError.upgradeVersionRequired') }, 400) };
    }
    if (body?.source === 'staged' || body?.source === 'release') source = body.source;
    if (typeof body?.sha256 === 'string' && body.sha256.trim()) sha256 = body.sha256.trim();
    // 未知字段一律忽略：2.3.6 节点如此，新字段也只认字面 true。
    if (body?.requireFastSource === true) requireFastSource = true;
  } catch {
    version = '';
  }
  if (!version || !isReleaseVersion(version)) {
    return { error: json({ error: t('apiError.upgradeVersionRequired') }, 400) };
  }
  return { version, source, sha256, requireFastSource };
}

function startUpgradeErrorResponse(
  result: {
    ok: false;
    code: string;
    status: UpgradeStatus;
    verdict?: 'slow' | 'unreachable';
    elapsedMs?: number;
    bytes?: number;
  },
  isReleaseSpeedFailure: (value: { code: string }) => boolean
): Response {
  if (result.code === 'UPGRADE_NOT_ALLOWED') {
    return json({ error: t('apiError.upgradeNotAllowed') }, 403);
  }
  if (result.code === 'PACKAGE_NOT_STAGED') {
    return json({ code: 'PACKAGE_NOT_STAGED' }, 409);
  }
  if (result.code === 'UPGRADE_SIGNATURE_REQUIRED') {
    return json({ code: 'UPGRADE_SIGNATURE_REQUIRED' }, 409);
  }
  if (result.code === 'UPGRADE_DOWNGRADE_REFUSED') {
    return json({ code: 'UPGRADE_DOWNGRADE_REFUSED' }, 409);
  }
  if (isReleaseSpeedFailure(result)) {
    return json(
      {
        code: result.code,
        verdict: result.verdict,
        elapsedMs: result.elapsedMs,
        bytes: result.bytes,
      },
      409
    );
  }
  return json({ ...result.status, error: t('apiError.upgradeInProgress') }, 409);
}

async function handleStartUpgradeOpen(req: Request): Promise<Response> {
  const parsed = await parseStartUpgradeRequest(req);
  if ('error' in parsed) return parsed.error;
  if (parsed.source === 'staged' && !requestIsStagedAuthenticated(req)) {
    return stagedRequiresAuth();
  }
  const { isReleaseSpeedFailure, startLocalUpgradeAttempt } = await import(
    '../system/upgrade-service'
  );
  const result = await startLocalUpgradeAttempt(parsed.version, {
    source: parsed.source,
    sha256: parsed.sha256,
    remote: requestIsRemotelyInitiated(req),
    requireFastSource: parsed.requireFastSource,
  });
  if (!result.ok) return startUpgradeErrorResponse(result, isReleaseSpeedFailure);
  return json(result.status);
}

async function handleCancelUpgradeOpen(): Promise<Response> {
  const { upgradeController } = await import('../system/upgrade');
  const result = await upgradeController.cancel();
  if (!result.ok) {
    return json({ code: result.code, ...result.status }, 409);
  }
  return json(result.status);
}

async function handleDeleteStagedPackageOpen(req: Request): Promise<Response> {
  if (!requestIsStagedAuthenticated(req)) {
    return stagedRequiresAuth();
  }
  const info = getSystemInfo();
  if (!info.canSelfUpdate) {
    return json({ error: t('apiError.upgradeNotAllowed') }, 403);
  }
  const url = new URL(req.url);
  const version = (url.searchParams.get('version') ?? '').trim();
  if (!version || !isReleaseVersion(version)) {
    return json({ error: t('apiError.upgradeVersionRequired') }, 400);
  }
  const { upgradeController } = await import('../system/upgrade');
  const result = await upgradeController.removeStagedPackage(version);
  if (!result.ok) {
    return json({ code: 'PACKAGE_NOT_STAGED' }, 404);
  }
  return json({ ok: true });
}

const SHA256_HEX = /^[0-9a-fA-F]{64}$/;

type StagedPackageQuery = { error: Response } | { version: string; sha256: string };

function parseStagedPackageQuery(req: Request): StagedPackageQuery {
  const url = new URL(req.url);
  const version = (url.searchParams.get('version') ?? '').trim();
  const sha256 = (url.searchParams.get('sha256') ?? '').trim();
  if (!version || !isReleaseVersion(version) || !SHA256_HEX.test(sha256)) {
    return { error: json({ error: t('apiError.upgradeVersionRequired') }, 400) };
  }
  return { version, sha256: sha256.toLowerCase() };
}

/** `offset` 缺省 / 0 = 从头写；非法值一律按 0 处理，服务端再用 409 纠偏。 */
function parseStagedPackageOffset(req: Request): number {
  return parseNonNegQuery(req, 'offset') ?? 0;
}

function parseNonNegQuery(req: Request, name: string): number | undefined {
  const raw = new URL(req.url).searchParams.get(name);
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.trunc(n);
}

function parseStagedRangeQuery(req: Request): { length: number; total: number } | undefined {
  const length = parseNonNegQuery(req, 'length');
  const total = parseNonNegQuery(req, 'total');
  if (length === undefined || total === undefined) return undefined;
  return { length, total };
}

function emptyBodyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

function rejectStagedPackageRequest(req: Request): Response | null {
  if (!requestIsStagedAuthenticated(req)) return stagedRequiresAuth();
  if (!getSystemInfo().canSelfUpdate) {
    return json({ error: t('apiError.upgradeNotAllowed') }, 403);
  }
  return null;
}

async function handleStagedPackageStatusOpen(req: Request): Promise<Response> {
  const blocked = rejectStagedPackageRequest(req);
  if (blocked) return blocked;
  const parsed = parseStagedPackageQuery(req);
  if ('error' in parsed) return parsed.error;
  const { upgradeController } = await import('../system/upgrade');
  const result = await upgradeController.stagedPackageStatus(parsed.version, parsed.sha256);
  if (!result.ok) return json({ code: result.code }, result.status);
  return json({
    version: result.version,
    sha256: result.sha256,
    receivedBytes: result.receivedBytes,
    complete: result.complete,
    ranges: result.ranges,
  });
}

/** 清单体上限：SHA256SUMS 原文 + 一行签名，正常只有几百字节。 */
const MANIFEST_BODY_MAX_BYTES = 64 * 1024;

type ManifestBody = { version: string; sums: unknown; sig: unknown; asset: unknown };

async function readManifestBody(req: Request): Promise<ManifestBody | null> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MANIFEST_BODY_MAX_BYTES) return null;
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return null;
  }
  if (raw.length > MANIFEST_BODY_MAX_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const body = parsed as {
      version?: unknown;
      sums?: unknown;
      sig?: unknown;
      asset?: unknown;
    };
    if (typeof body.version !== 'string' || !isReleaseVersion(body.version.trim())) return null;
    return { version: body.version.trim(), sums: body.sums, sig: body.sig, asset: body.asset };
  } catch {
    return null;
  }
}

async function handleStagePackageManifestOpen(req: Request): Promise<Response> {
  const blocked = rejectStagedPackageRequest(req);
  if (blocked) return blocked;
  const body = await readManifestBody(req);
  if (!body) return json({ code: 'BAD_REQUEST' }, 400);
  const { upgradeController } = await import('../system/upgrade');
  const result = await upgradeController.putPackageManifest(body.version, {
    sums: body.sums,
    sig: body.sig,
    asset: body.asset,
  });
  if (!result.ok) return json({ code: result.code }, result.status);
  return json({ version: result.version, sha256: result.sha256, keyId: result.keyId });
}

function stagedPutCap(
  offset: number,
  range: { length: number; total: number } | undefined,
  declared: number
): boolean {
  const hasLength = Number.isFinite(declared) && declared > 0;
  const span = hasLength ? offset + declared : range ? offset + range.length : offset;
  const totalCap = range?.total ?? span;
  return span > STAGED_PACKAGE_MAX_BYTES || totalCap > STAGED_PACKAGE_MAX_BYTES;
}

function jsonStagePackageResult(result: {
  ok: boolean;
  status?: number;
  code?: string;
  receivedBytes?: number;
  version?: string;
  sha256?: string;
  bytes?: number;
}): Response {
  if (!result.ok) {
    const extra =
      result.code === 'UPGRADE_OFFSET_MISMATCH' || result.code === 'PACKAGE_INCOMPLETE'
        ? { receivedBytes: result.receivedBytes }
        : {};
    return json({ code: result.code, ...extra }, result.status ?? 500);
  }
  return json({ version: result.version, sha256: result.sha256, bytes: result.bytes });
}

async function handleStagePackageOpen(req: Request): Promise<Response> {
  const blocked = rejectStagedPackageRequest(req);
  if (blocked) return blocked;
  const parsed = parseStagedPackageQuery(req);
  if ('error' in parsed) return parsed.error;
  const offset = parseStagedPackageOffset(req);
  const range = parseStagedRangeQuery(req);
  const declared = Number(req.headers.get('content-length') ?? '');
  if (stagedPutCap(offset, range, declared)) return json({ code: 'PACKAGE_TOO_LARGE' }, 413);
  const hasLength = Number.isFinite(declared) && declared > 0;
  const body = req.body ?? (offset > 0 || range ? emptyBodyStream() : null);
  const { upgradeController } = await import('../system/upgrade');
  return jsonStagePackageResult(
    await upgradeController.stagePackage(parsed.version, parsed.sha256, body, {
      offset,
      expectedBytes: hasLength ? offset + declared : undefined,
      length: range?.length,
      total: range?.total,
    })
  );
}

async function handleStartUninstallOpen(req: Request): Promise<Response> {
  const { startLocalUninstall } = await import('../system/uninstall');
  return startLocalUninstall(req);
}

async function handleUninstallStatusOpen(req: Request): Promise<Response> {
  const { readLocalUninstallStatus, requireUninstallAuth } = await import('../system/uninstall');
  if (!requireUninstallAuth(req)) {
    return json({ code: 'UNAUTHORIZED' }, 401);
  }
  return json(readLocalUninstallStatus());
}
