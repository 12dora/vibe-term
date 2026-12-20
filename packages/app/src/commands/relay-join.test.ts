import { RELAY_TOKEN_HEADER, readHeaderPair } from '../../../shared/src/http/mesh-headers';
import '../lib/test-master-key';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MeshRelayStore } from '../../../../apps/gateway/src/auth/mesh-relay-store';
import { ensureNodeIdentity } from '../../../../apps/gateway/src/auth/node-identity-service';
import {
  encodePasskeyAssertionSig,
  makeVerifyPasskeyAssertion,
  verifyRegistration,
} from '../../../../apps/gateway/src/auth/passkey';
import { createEs256Authenticator } from '../../../../apps/gateway/src/auth/passkey-test-fixtures';
import { RelayCaPinStore } from '../../../../apps/gateway/src/auth/relay-ca-pin-store';
import {
  UserKeyService,
  kdfParamsFromJson,
} from '../../../../apps/gateway/src/auth/user-key-service';
import { RelaySecrets } from '../../../../apps/gateway/src/mesh/relay-secrets';
import {
  buildKeyLogRecord,
  createEnrollment,
  decodeBase64url,
  decodeCertificate,
  encodeAddPasskeyPayload,
  encodeAdmitNodePayload,
  encodeBase64url,
  encodeKeyLogRecord,
  encodeMetaKeyPayload,
  encodeRevokeNodePayload,
  encodeSetRelaysPayload,
  hexToBytes,
  randomBytes,
  sha256,
} from '../../../shared/src/auth';
import {
  type RelayJoinTokenEntry,
  encodeRelayJoinToken,
  encodeRelayKeyLogPlaintext,
  enrollSas,
  generateTenantKey,
  sealEnvelope,
} from '../../../shared/src/relay';
import { setLang, t } from '../i18n';
import { parseArgs } from '../lib/args';
import { readEnvFile } from '../lib/env-file';
import type { FetchLike } from '../lib/fetch-like';
import { type LocalAuthContext, openLocalAuth } from '../lib/local-auth';
import { deriveRootKey } from '../lib/password';
import { resolveRelayJoinCaFingerprint } from '../lib/relay-ca';
import { readRelayUplink } from '../lib/relay-store';
import { createCa, spkiFingerprint } from '../tls/cert-authority';
import type { CliIo } from './cli-io';
import {
  orderRelayEntries,
  relayJoinRoleName,
  runRelayJoin,
  runRelayJoinCommand,
} from './relay-join';
import { RELAY_ENROLLMENT_LOOKUP_MISSING } from './relay-join-failover';
import { runUserAdd } from './user';

const MIGRATIONS = resolve(import.meta.dir, '../../../../apps/gateway/drizzle');
const PASSWORD = 'relay-join-password';
const RELAY_A = 'https://relay-a.example';
const RELAY_B = 'https://relay-b.example';
const TENANT_A = 'ab'.repeat(16);
const TENANT_B = 'cd'.repeat(16);
const TOKEN_A = new Uint8Array(32).fill(0xa1);
const TOKEN_B = new Uint8Array(32).fill(0xb2);
const ENTRY_A: RelayJoinTokenEntry = { url: RELAY_A, tenantId: TENANT_A, token: TOKEN_A };
const ENTRY_B: RelayJoinTokenEntry = { url: RELAY_B, tenantId: TENANT_B, token: TOKEN_B };
const handles: LocalAuthContext[] = [];

afterEach(() => {
  for (const ctx of handles.splice(0)) ctx.close();
});

async function openAuth(username?: string, roles = 'node'): Promise<LocalAuthContext> {
  const auth = await openLocalAuth({
    memory: true,
    migrationsFolder: MIGRATIONS,
    env: { VIBETERM_MASTER_KEY: process.env.VIBETERM_MASTER_KEY || '', VIBETERM_ROLES: roles },
  });
  handles.push(auth);
  if (username) {
    await runUserAdd(parseArgs(['user', 'add', username]), username, {
      auth,
      password: PASSWORD,
      log: () => undefined,
    });
  }
  return auth;
}

type KeyLogRow = { seq: number; bytes: Uint8Array; sig: Uint8Array };

type Tenant = {
  auth: LocalAuthContext;
  userId: string;
  rootKey: Awaited<ReturnType<typeof deriveRootKey>>;
  enrollSk: Uint8Array;
  enrollPk: Uint8Array;
  authorizationBytes: Uint8Array;
  authorizationSig: Uint8Array;
  logKey: Uint8Array;
  keyLog: KeyLogRow[];
  rootPublicKey: Uint8Array;
  keyLogHeadHash: Uint8Array;
  entries: RelayJoinTokenEntry[];
};

function readKeyLog(auth: LocalAuthContext, userId: string): KeyLogRow[] {
  return auth.keyLogStore
    .list(userId)
    .map((row) => ({ seq: row.seq, bytes: row.bytes, sig: row.sig }));
}

/** 建一个真租户：genesis + 自承认，再签一张 enrollment，供 r3 串使用。 */
async function makeTenant(entries: RelayJoinTokenEntry[]): Promise<Tenant> {
  const auth = await openAuth('tina');
  const user = auth.userStore.getByUsername('tina');
  if (!user) throw new Error('missing tina');
  const rootKey = await deriveRootKey(PASSWORD, kdfParamsFromJson(user.kdfParamsJson));
  const enrollment = await createEnrollment(rootKey, {
    uid: user.id,
    rootEpoch: user.rootEpoch,
    now: Date.now(),
    ttlMs: 600_000,
  });
  return {
    auth,
    userId: user.id,
    rootKey,
    enrollSk: enrollment.enrollSk,
    enrollPk: enrollment.enrollPk,
    authorizationBytes: enrollment.authorizationBytes,
    authorizationSig: enrollment.authorizationSig,
    logKey: generateTenantKey(),
    keyLog: readKeyLog(auth, user.id),
    rootPublicKey: user.rootPublicKey,
    keyLogHeadHash: user.keyLogHeadHash,
    entries,
  };
}

function joinTokenFor(tenant: Tenant, caFingerprint?: string): string {
  return encodeRelayJoinToken({
    enrollSk: tenant.enrollSk,
    rootPublicKey: tenant.rootPublicKey,
    keyLogHeadHash: tenant.keyLogHeadHash,
    logKey: tenant.logKey,
    relays: tenant.entries,
    ...(caFingerprint ? { caFingerprint } : {}),
  });
}

/** 加一条根签名的 `meta-key`：join 码生成之后租户继续记账的正常情形。 */
async function appendRootMetaKey(tenant: Tenant, epoch: number): Promise<void> {
  const applied = await tenant.auth.userKeys.signAndApply(tenant.userId, tenant.rootKey, {
    type: 'meta-key',
    payload: encodeMetaKeyPayload({ epoch, entries: [] }),
  });
  if (!applied.ok) throw new Error(`meta-key append failed: ${applied.error}`);
  tenant.keyLog = readKeyLog(tenant.auth, tenant.userId);
}

/** 追加一条根签名的 `set-relays`：租户的权威中继表，顺序即 priority。 */
async function appendSetRelays(tenant: Tenant, targets: RelayJoinTokenEntry[]): Promise<void> {
  const applied = await tenant.auth.userKeys.signAndApply(tenant.userId, tenant.rootKey, {
    type: 'set-relays',
    payload: encodeSetRelaysPayload({
      mode: 'ordered',
      relays: targets.map((target, priority) => ({
        url: target.url,
        tenant_id: hexToBytes(target.tenantId),
        token: target.token,
        priority,
      })),
      log_key: [],
      meta_key: {
        epoch: tenant.auth.userKeys.currentState(tenant.userId).metaKeyEpoch,
        entries: [],
      },
    }),
  });
  if (!applied.ok) throw new Error(`set-relays append failed: ${applied.error}`);
  tenant.keyLog = readKeyLog(tenant.auth, tenant.userId);
}

/** 先 `add-passkey`（根签名），再用这把 passkey 签一条 `meta-key`。 */
async function appendPasskeySignedMetaKey(tenant: Tenant): Promise<void> {
  const origin = 'https://vibeterm.example';
  const rpId = 'vibeterm.example';
  const authenticator = await createEs256Authenticator();
  const registration = await authenticator.register({
    challenge: new Uint8Array(32).fill(3),
    rpId,
    origin,
    counter: 0,
  });
  const payload = await verifyRegistration({
    response: registration,
    expectedChallenge: encodeBase64url(new Uint8Array(32).fill(3)),
    origin,
    rpId,
  });
  if (!payload) throw new Error('registration failed');
  const added = await tenant.auth.userKeys.signAndApply(tenant.userId, tenant.rootKey, {
    type: 'add-passkey',
    payload: encodeAddPasskeyPayload(payload),
  });
  if (!added.ok) throw new Error(`add-passkey failed: ${added.error}`);

  const state = tenant.auth.userKeys.currentState(tenant.userId);
  const record = buildKeyLogRecord(state.head, state.rootEpoch, {
    uid: tenant.userId,
    type: 'meta-key',
    payload: encodeMetaKeyPayload({ epoch: 1, entries: [] }),
    signer: 'passkey',
    credential_id: payload.credential_id,
  });
  const bytes = encodeKeyLogRecord(record);
  const assertion = await authenticator.assert({
    challenge: sha256(bytes),
    rpId,
    origin,
    counter: 1,
  });
  const service = new UserKeyService({
    db: tenant.auth.db,
    userStore: tenant.auth.userStore,
    keyLogStore: tenant.auth.keyLogStore,
    nodeSessionStore: tenant.auth.nodeSessionStore,
    verifyPasskeyAssertion: makeVerifyPasskeyAssertion(tenant.auth.userStore),
  });
  const applied = await service.apply(tenant.userId, {
    bytes,
    sig: encodePasskeyAssertionSig(assertion),
  });
  if (!applied.ok) throw new Error(`passkey meta-key failed: ${applied.error}`);
  tenant.keyLog = readKeyLog(tenant.auth, tenant.userId);
}

/** 现有设备点「确认加入」：用 enrollment 的 root 授权给 redeem 来的证书签 admit-node。 */
async function admitJoiner(tenant: Tenant, redeemed: RedeemBody): Promise<void> {
  const applied = await tenant.auth.userKeys.signAndApply(tenant.userId, tenant.rootKey, {
    type: 'admit-node',
    payload: encodeAdmitNodePayload({
      authorization_bytes: tenant.authorizationBytes,
      authorization_sig: tenant.authorizationSig,
      certificate_bytes: decodeBase64url(redeemed.certificate),
      cert_sig: decodeBase64url(redeemed.cert_sig),
    }),
  });
  if (!applied.ok) throw new Error(`admit-node append failed: ${applied.error}`);
  tenant.keyLog = readKeyLog(tenant.auth, tenant.userId);
}

async function revokeJoiner(tenant: Tenant, redeemed: RedeemBody): Promise<void> {
  const nodeId = decodeCertificate(decodeBase64url(redeemed.certificate)).node_id;
  const applied = await tenant.auth.userKeys.signAndApply(tenant.userId, tenant.rootKey, {
    type: 'revoke-node',
    payload: encodeRevokeNodePayload({ node_id: nodeId, reason: 'lost' }),
  });
  if (!applied.ok) throw new Error(`revoke-node append failed: ${applied.error}`);
  tenant.keyLog = readKeyLog(tenant.auth, tenant.userId);
}

type RelayOptions = {
  lookupStatus?: number;
  lookupCode?: string;
  lookupExp?: number;
  lookupNow?: number;
  lookupUsedAt?: number | null;
  /** enrollment lookup 回一个没有契约错误体的 404（老中继缺这条路由，或前面的代理页）。 */
  lookupMissingRoute?: boolean;
  /** enrollment lookup 回 404 RELAY_TENANT_NOT_FOUND。 */
  lookupTenantMissing?: boolean;
  redeemStatus?: number;
  /** redeem 拒绝时的错误码；缺省 RELAY_ENROLLMENT_USED。 */
  redeemCode?: string;
  failFirstRelay?: boolean;
  keyLogOverride?: KeyLogRow[];
  /** 永不返回的中继：用来验证请求超时后会 failover。 */
  hangOrigins?: string[];
  /** redeem 回一个超大响应体。 */
  oversizeRedeem?: boolean;
  caPemByOrigin?: Record<string, string>;
  /** 这些 origin 的 enrollment lookup 回 404：应换下一台。 */
  unknownEnrollmentOrigins?: string[];
  /** redeem 时现有设备立刻批准：返回的密钥日志已含本机的 admit-node。 */
  admitOnRedeem?: boolean;
  /** redeem 只回前 N 条并置 has_more：加入方必须再 GET …/keylog。 */
  redeemPrefixRows?: number;
};

type RelayCall = {
  origin: string;
  path: string;
  method: string;
  token: string | null;
  tls: unknown;
};

type RedeemBody = { certificate: string; cert_sig: string };

async function sealKeyLogRows(tenant: Tenant, rows: KeyLogRow[]) {
  return await Promise.all(
    rows.map(async (row) => ({
      seq: row.seq,
      blob: await sealEnvelope(
        tenant.logKey,
        'keylog',
        encodeRelayKeyLogPlaintext({ bytes: row.bytes, sig: row.sig })
      ),
    }))
  );
}

function fakeRelay(tenant: Tenant, options: RelayOptions = {}) {
  const calls: RelayCall[] = [];
  const redeemBodies: RedeemBody[] = [];
  const keyLogFromSeqs: number[] = [];
  const fetcher: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    calls.push({
      origin: url.origin,
      path: url.pathname,
      method: init?.method ?? 'GET',
      token: readHeaderPair(headers, RELAY_TOKEN_HEADER),
      tls: (init as { tls?: unknown } | undefined)?.tls,
    });
    if (options.hangOrigins?.includes(url.origin)) {
      return await new Promise<Response>((_resolve, reject) => {
        (init?.signal as AbortSignal | undefined)?.addEventListener('abort', () =>
          reject(new Error('aborted'))
        );
      });
    }
    if (url.pathname === '/api/tls/ca.crt') {
      const pem = options.caPemByOrigin?.[url.origin];
      if (!pem) return new Response('no ca', { status: 404 });
      return new Response(pem, { status: 200 });
    }
    if (options.failFirstRelay && url.origin === RELAY_A) {
      throw new TypeError('Unable to connect');
    }
    // 每台中继只认自己签发的租户令牌。
    const entry = tenant.entries.find((item) => item.url === url.origin);
    // 两个名字都必须发出来：老中继只认旧名，新中继优先读新名
    if (headers.get(RELAY_TOKEN_HEADER.name) !== headers.get(RELAY_TOKEN_HEADER.legacy)) {
      return Response.json({ error: 'RELAY_TOKEN_HEADER_MISMATCH' }, { status: 401 });
    }
    if (!entry || readHeaderPair(headers, RELAY_TOKEN_HEADER) !== encodeBase64url(entry.token)) {
      return new Response(JSON.stringify({ error: { code: 'RELAY_TOKEN_INVALID' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (!url.pathname.startsWith(`/api/relay/tenants/${entry.tenantId}/`)) {
      return new Response(JSON.stringify({ error: { code: 'RELAY_TENANT_UNKNOWN' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/enrollments/redeem')) {
      if (options.redeemStatus) {
        const code = options.redeemCode ?? 'RELAY_ENROLLMENT_USED';
        return new Response(JSON.stringify({ error: { code } }), {
          status: options.redeemStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (options.oversizeRedeem) {
        return new Response(`{"pad":"${'x'.repeat(20 * 1024 * 1024)}"}`, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const redeemBody = JSON.parse(String(init?.body ?? '{}')) as RedeemBody;
      redeemBodies.push(redeemBody);
      if (options.admitOnRedeem) await admitJoiner(tenant, redeemBody);
      const allRows = options.keyLogOverride ?? tenant.keyLog;
      const prefixRows =
        options.redeemPrefixRows != null ? allRows.slice(0, options.redeemPrefixRows) : allRows;
      const hasMore = options.redeemPrefixRows != null && allRows.length > options.redeemPrefixRows;
      return new Response(
        JSON.stringify({
          tenant_id: entry.tenantId,
          relays: [url.origin],
          rtc: { stun: [], turn: null },
          key_log: await sealKeyLogRows(tenant, prefixRows),
          has_more: hasMore,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.pathname.endsWith('/keylog') && (init?.method ?? 'GET') === 'GET') {
      const fromSeq = Number(url.searchParams.get('from_seq') ?? '1');
      keyLogFromSeqs.push(fromSeq);
      const rows = (options.keyLogOverride ?? tenant.keyLog).filter((row) => row.seq >= fromSeq);
      return Response.json({ key_log: await sealKeyLogRows(tenant, rows), has_more: false });
    }
    if (url.pathname.includes('/enrollments/')) {
      if (options.lookupTenantMissing) {
        return new Response(JSON.stringify({ error: { code: 'RELAY_TENANT_NOT_FOUND' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (options.unknownEnrollmentOrigins?.includes(url.origin)) {
        return new Response(JSON.stringify({ error: { code: 'RELAY_ENROLLMENT_UNKNOWN' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (options.lookupMissingRoute) {
        return new Response('not found', { status: 404 });
      }
      if (options.lookupStatus) {
        return new Response(
          JSON.stringify({ error: { code: options.lookupCode ?? 'RELAY_NOT_FOUND' } }),
          {
            status: options.lookupStatus,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      return new Response(
        JSON.stringify({
          authorization: encodeBase64url(tenant.authorizationBytes),
          authorization_sig: encodeBase64url(tenant.authorizationSig),
          exp: options.lookupExp ?? Date.now() + 600_000,
          used_at: options.lookupUsedAt ?? null,
          ...(options.lookupNow !== undefined ? { now: options.lookupNow } : {}),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetcher, redeemBodies, keyLogFromSeqs };
}

describe('orderRelayEntries', () => {
  const decoded = { relays: [ENTRY_A, ENTRY_B] } as never;

  test('keeps the token order when no url is given', () => {
    expect(orderRelayEntries(decoded, '').map((entry) => entry.url)).toEqual([RELAY_A, RELAY_B]);
  });

  test('moves the requested relay to the front, credentials included', () => {
    const ordered = orderRelayEntries(decoded, `${RELAY_B}/`);
    expect(ordered.map((entry) => entry.url)).toEqual([RELAY_B, RELAY_A]);
    expect(ordered[0].tenantId).toBe(TENANT_B);
    expect(ordered[0].token).toEqual(TOKEN_B);
  });

  test('ignores a url that is not in the token', () => {
    const warnings: string[] = [];
    const ordered = orderRelayEntries(decoded, 'https://other.example', (message) =>
      warnings.push(message)
    );
    expect(ordered.map((entry) => entry.url)).toEqual([RELAY_A, RELAY_B]);
    expect(warnings.join(' ')).toContain('ignored');
  });
});

describe('relayJoinRoleName', () => {
  test('keeps the relay role and turns the hub role off', () => {
    expect(relayJoinRoleName('relay,node')).toBe('relay,node');
    expect(relayJoinRoleName('relay')).toBe('relay,node');
    expect(relayJoinRoleName('hub,node')).toBe('node');
    expect(relayJoinRoleName('node')).toBe('node');
    expect(relayJoinRoleName(undefined)).toBe('node');
    expect(relayJoinRoleName('garbage')).toBe('node');
  });
});

describe('relay join with an r3 token', () => {
  for (const failure of [false, true]) {
    test(`中继令牌加入在提交配置后安装直连插件，失败不影响加入（failure=${failure}）`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'vibeterm-relay-direct-'));
      try {
        const tenant = await makeTenant([ENTRY_A]);
        const token = joinTokenFor(tenant);
        const joiner = await openAuth();
        joiner.installDir = dir;
        joiner.envPath = join(dir, 'app.env');
        await writeFile(joiner.envPath, 'VIBETERM_ROLES=standalone\nOTHER=keep\n');
        const { fetcher } = fakeRelay(tenant);
        const logs: string[] = [];
        let installed = false;
        let restarted = false;
        const result = await runRelayJoin(
          parseArgs(['relay', 'join', '--token', token, ...(failure ? ['--no-restart'] : [])]),
          '',
          token,
          {
            auth: joiner,
            fetcher,
            enableDirect: async ({ installDir, signal }) => {
              installed = true;
              expect(installDir).toBe(dir);
              expect(signal).toBeInstanceOf(AbortSignal);
              expect((await readEnvFile(joiner.envPath)).VIBETERM_ROLES).toBe('node');
              expect(restarted).toBe(false);
              if (failure) throw new Error('registry offline');
              return { ok: true, platformId: 'linux-x64-gnu', version: '0.33.0', addonPath: '' };
            },
            restart: async () => {
              restarted = true;
            },
            log: (line) => logs.push(line),
          }
        );
        expect(result.userId).toBe(tenant.userId);
        expect(installed).toBe(true);
        expect(restarted).toBe(!failure);
        expect(result.restart).toBe(failure ? 'manual' : 'restarted');
        const env = await readEnvFile(joiner.envPath);
        expect(env.OTHER).toBe('keep');
        if (failure) expect(logs.some((line) => line.includes('registry offline'))).toBe(true);
        else expect(env.VIBETERM_DIRECT_ENABLED).toBe('true');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test('redeems, verifies the chain and switches the node to the relay uplink', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const token = joinTokenFor(tenant);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant);
    const logs: string[] = [];
    const result = await runRelayJoin(
      parseArgs(['relay', 'join', '--token', token, '--name', 'laptop']),
      '',
      token,
      { auth: joiner, fetcher, skipRestart: true, log: (line) => logs.push(line) }
    );

    expect(result.tenantId).toBe(TENANT_A);
    expect(result.relayUrl).toBe(RELAY_A);
    expect(result.relayUrls).toEqual([RELAY_A]);
    expect(result.userId).toBe(tenant.userId);
    expect(result.admitted).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST']);
    expect(calls[1].path).toBe(`/api/relay/tenants/${TENANT_A}/enrollments/redeem`);

    const committed = joiner.userStore.getById(tenant.userId);
    expect(committed?.rootPublicKey).toEqual(tenant.rootPublicKey);
    expect(joiner.keyLogStore.list(tenant.userId)).toHaveLength(tenant.keyLog.length);

    const uplink = readRelayUplink(joiner);
    expect(uplink.kind).toBe('relay');
    expect(uplink.name).toBe('laptop');
    expect(uplink.relays).toEqual([
      {
        url: RELAY_A,
        tenantId: TENANT_A,
        priority: 0,
        kicked: false,
        kickedReason: null,
        enrollPasswordKnown: false,
      },
    ]);

    const store = new MeshRelayStore(joiner.db);
    expect(await store.getSecret('log', 0)).toEqual(tenant.logKey);
    const stored = await store.getRelay(RELAY_A);
    expect(stored?.token).toEqual(TOKEN_A);
    expect(logs[0]).toMatch(/\d{4}-\d{4}/);
    expect(logs[1]).toBe(t('relay.join.relay', { url: RELAY_A, tenantId: TENANT_A }));
    expect(logs.some((line) => /39001\/tcp/.test(line) && /40000-40099\/udp/.test(line))).toBe(
      true
    );
    expect(logs.at(-1)).toBe(t('relay.join.pending'));
    expect(result.watch?.nodeIdHex).toBe((await joiner.identityStore.load())?.nodeId);
  });

  test('the node identity carries the joined certificate', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    const identity = await joiner.identityStore.load();
    expect(identity?.userId).toBe(tenant.userId);
    const cert = JSON.parse(identity?.certificateJson ?? '{}') as { certificate?: string };
    const decoded = decodeCertificate(
      Uint8Array.from(
        Buffer.from((cert.certificate ?? '').replaceAll('-', '+').replaceAll('_', '/'), 'base64')
      )
    );
    expect(decoded.uid).toBe(tenant.userId);
    expect(Buffer.from(decoded.node_id).toString('hex')).toBe(
      Buffer.from(hexToBytes(identity?.nodeId ?? '')).toString('hex')
    );
  });

  test('falls over to the next relay with that relay own credentials', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, { failFirstRelay: true });
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    expect(result.relayUrl).toBe(RELAY_B);
    expect(result.tenantId).toBe(TENANT_B);
    expect(calls[0].origin).toBe(RELAY_A);
    const onB = calls.filter((call) => call.origin === RELAY_B);
    expect(onB).toHaveLength(2);
    for (const call of onB) {
      expect(call.token).toBe(encodeBase64url(TOKEN_B));
      expect(call.path.startsWith(`/api/relay/tenants/${TENANT_B}/`)).toBe(true);
    }
    const store = new MeshRelayStore(joiner.db);
    expect((await store.getRelay(RELAY_A))?.token).toEqual(TOKEN_A);
    expect((await store.getRelay(RELAY_B))?.token).toEqual(TOKEN_B);
    expect(readRelayUplink(joiner).relays.map((row) => row.url)).toEqual([RELAY_A, RELAY_B]);
  });

  test('a request that never answers times out and fails over', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, { hangOrigins: [RELAY_A] });
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
      relayTimeoutMs: 25,
    });
    expect(result.relayUrl).toBe(RELAY_B);
    expect(calls[0].origin).toBe(RELAY_A);
  });

  test('an oversized redeem body is refused', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant, { oversizeRedeem: true });
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
        auth: joiner,
        fetcher,
        skipRestart: true,
      })
    ).rejects.toThrow('exceeds');
    expect(readRelayUplink(joiner).kind).toBe('none');
  });

  test('lookup 404 RELAY_ENROLLMENT_UNKNOWN on the first relay continues to the next', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, { unknownEnrollmentOrigins: [RELAY_A] });
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    expect(result.relayUrl).toBe(RELAY_B);
    expect(result.tenantId).toBe(TENANT_B);
    expect(calls.some((call) => call.origin === RELAY_A)).toBe(true);
    expect(
      calls.some((call) => call.origin === RELAY_B && call.path.endsWith('/enrollments/redeem'))
    ).toBe(true);
  });

  test('a 404 without a contract error body names the missing lookup route', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant, { lookupMissingRoute: true });
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
        auth: joiner,
        fetcher,
        skipRestart: true,
      })
    ).rejects.toThrow(RELAY_ENROLLMENT_LOOKUP_MISSING);
  });

  test('a lookup 404 RELAY_NOT_FOUND is an expired or mistyped join code, not an old relay', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant, { lookupStatus: 404 });
    const error = await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
    }).catch((caught) => caught);
    expect(error).toMatchObject({ name: 'RelayApiError', status: 404, code: 'RELAY_NOT_FOUND' });
    expect(error.message).not.toContain('upgrade the relay');
  });

  test('a lookup 404 RELAY_TENANT_NOT_FOUND stays a tenant-not-found error and stops', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, { lookupTenantMissing: true });
    const error = await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
    }).catch((caught) => caught);
    expect(error).toMatchObject({ name: 'RelayApiError', code: 'RELAY_TENANT_NOT_FOUND' });
    expect(calls.some((call) => call.origin === RELAY_B)).toBe(false);
  });

  test('when every relay misses the enrollment the last error is the invalid-or-expired one', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, { unknownEnrollmentOrigins: [RELAY_A, RELAY_B] });
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    ).catch((caught) => caught);
    expect(calls.map((call) => call.origin)).toEqual([RELAY_A, RELAY_B]);
    expect(error.message).toBe(
      t('relay.join.failed', { reason: t('relay.join.reason.codeInvalid') })
    );
  });

  test('a redeem rejection is not retried and leaves the node on its old uplink', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, { redeemStatus: 400 });
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
        auth: joiner,
        fetcher,
        skipRestart: true,
      })
    ).rejects.toThrow('RELAY_ENROLLMENT_USED');
    expect(calls.filter((call) => call.path.endsWith('/redeem'))).toHaveLength(1);
    expect(readRelayUplink(joiner).kind).toBe('none');
  });

  test('a key log missing the anchor record is rejected', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const truncated = tenant.keyLog.slice(0, tenant.keyLog.length - 1);
    const { fetcher } = fakeRelay(tenant, { keyLogOverride: truncated });
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
        auth: joiner,
        fetcher,
        skipRestart: true,
      })
    ).rejects.toThrow('key log rejected');
    expect(readRelayUplink(joiner).kind).toBe('none');
  });

  test('redeem has_more pages GET keylog before committing', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const token = joinTokenFor(tenant);
    await appendRootMetaKey(tenant, 1);
    await appendRootMetaKey(tenant, 2);
    const joiner = await openAuth();
    const { calls, keyLogFromSeqs, fetcher } = fakeRelay(tenant, { redeemPrefixRows: 1 });
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', token, {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    expect(result.userId).toBe(tenant.userId);
    expect(calls.some((call) => call.path.endsWith('/keylog') && call.method === 'GET')).toBe(true);
    expect(keyLogFromSeqs[0]).toBe(2);
    expect(joiner.keyLogStore.list(tenant.userId)).toHaveLength(tenant.keyLog.length);
  });

  test('redeem has_more does not commit when GET keylog fails', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const token = joinTokenFor(tenant);
    await appendRootMetaKey(tenant, 1);
    const joiner = await openAuth();
    const inner = fakeRelay(tenant, { redeemPrefixRows: 1 });
    const fetcher: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/keylog') && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return inner.fetcher(input, init);
    };
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', token, {
        auth: joiner,
        fetcher,
        skipRestart: true,
        log: () => undefined,
      })
    ).rejects.toThrow();
    expect(readRelayUplink(joiner).kind).toBe('none');
  });

  test('records appended after the join code was created are accepted', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const token = joinTokenFor(tenant);
    await appendRootMetaKey(tenant, 1);
    await appendRootMetaKey(tenant, 2);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', token, {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    expect(result.userId).toBe(tenant.userId);
    expect(joiner.keyLogStore.list(tenant.userId)).toHaveLength(tenant.keyLog.length);
  });

  test('a chain carrying a passkey-signed record replays instead of unknown_signer', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const token = joinTokenFor(tenant);
    await appendPasskeySignedMetaKey(tenant);
    expect(tenant.keyLog.length).toBeGreaterThan(3);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', token, {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    expect(result.userId).toBe(tenant.userId);
    expect(joiner.keyLogStore.list(tenant.userId)).toHaveLength(tenant.keyLog.length);
  });

  test('a blob sealed with a different K_log cannot be opened', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const wrongKeyTenant = { ...tenant, logKey: generateTenantKey() };
    const { fetcher } = fakeRelay(wrongKeyTenant);
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
        auth: joiner,
        fetcher,
        skipRestart: true,
      })
    ).rejects.toThrow('envelope authentication failed');
  });

  test('a malformed r3 token is refused before any request', async () => {
    const joiner = await openAuth();
    let called = false;
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', 'r3.not-base64url!!', {
        auth: joiner,
        fetcher: (async () => {
          called = true;
          return new Response('{}');
        }) as FetchLike,
        skipRestart: true,
      })
    ).rejects.toThrow();
    expect(called).toBe(false);
  });
});

describe('r3 join against a multi-relay set-relays table', () => {
  const TABLE_TOKEN_A = new Uint8Array(32).fill(0x11);
  const TABLE_TOKEN_B = new Uint8Array(32).fill(0x22);
  const TABLE_A: RelayJoinTokenEntry = { ...ENTRY_A, token: TABLE_TOKEN_A };
  const TABLE_B: RelayJoinTokenEntry = { ...ENTRY_B, token: TABLE_TOKEN_B };

  async function joinTenant(tenant: Tenant) {
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const logs: string[] = [];
    const result = await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: (line) => logs.push(line),
    });
    const store = new MeshRelayStore(joiner.db);
    return { joiner, result, logs, store };
  }

  async function tokenOf(store: MeshRelayStore, url: string) {
    return (await store.getRelay(url))?.token;
  }

  async function snapshot(store: MeshRelayStore) {
    return await Promise.all(
      store.listRelayRows().map(async (row) => {
        const stored = await store.getRelay(row.url);
        return [row.url, row.tenantId, row.priority, stored?.token] as const;
      })
    );
  }

  test('r3 lists only relay A: the node is still configured for relay B, with the table tokens', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    await appendSetRelays(tenant, [TABLE_A, TABLE_B]);
    const { joiner, result, logs, store } = await joinTenant(tenant);

    const rows = readRelayUplink(joiner).relays;
    expect(rows.map((row) => [row.url, row.tenantId, row.priority])).toEqual([
      [RELAY_A, TENANT_A, 0],
      [RELAY_B, TENANT_B, 1],
    ]);
    expect(await tokenOf(store, RELAY_A)).toEqual(TABLE_TOKEN_A);
    expect(await tokenOf(store, RELAY_B)).toEqual(TABLE_TOKEN_B);
    expect(result.relayUrl).toBe(RELAY_A);
    expect(result.relayUrls).toEqual([RELAY_A, RELAY_B]);
    expect(logs[0]).toMatch(/\d{4}-\d{4}/);
    expect(logs[1]).toBe(t('relay.join.relay', { url: RELAY_A, tenantId: TENANT_A }));
    expect(logs[2]).toBe(t('relay.join.alsoConfigured', { urls: RELAY_B }));
  });

  test('r3 tokens that differ from the table never replace the root-signed ones', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    await appendSetRelays(tenant, [TABLE_A, TABLE_B]);
    const { result, store } = await joinTenant(tenant);

    expect(await tokenOf(store, RELAY_A)).toEqual(TABLE_TOKEN_A);
    expect(await tokenOf(store, RELAY_B)).toEqual(TABLE_TOKEN_B);
    expect(result.relayUrls).toEqual([RELAY_A, RELAY_B]);
  });

  test('the root-signed priority order wins over the r3 order', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    await appendSetRelays(tenant, [TABLE_B, TABLE_A]);
    const { result, store } = await joinTenant(tenant);

    expect(result.relayUrls).toEqual([RELAY_B, RELAY_A]);
    expect(store.listRelayRows().map((row) => row.priority)).toEqual([0, 1]);
  });

  test('a relay in the r3 token but not in set-relays is not persisted', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    await appendSetRelays(tenant, [TABLE_B]);
    const { result, store } = await joinTenant(tenant);

    expect(result.relayUrls).toEqual([RELAY_B]);
    expect(await tokenOf(store, RELAY_A)).toBeUndefined();
    expect(await tokenOf(store, RELAY_B)).toEqual(TABLE_TOKEN_B);
  });

  test('the same url under another tenant in set-relays yields one row and no unique-key error', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    await appendSetRelays(tenant, [{ ...TABLE_B, url: RELAY_A }]);
    const { result, store } = await joinTenant(tenant);

    expect(result.relayUrls).toEqual([RELAY_A]);
    expect(store.listRelayRows().map((row) => [row.url, row.tenantId])).toEqual([
      [RELAY_A, TENANT_B],
    ]);
    expect(await tokenOf(store, RELAY_A)).toEqual(TABLE_TOKEN_B);
  });

  test('the persisted table is what the gateway reconcile writes', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    await appendSetRelays(tenant, [TABLE_B, TABLE_A]);
    const { joiner, result, store } = await joinTenant(tenant);
    const before = await snapshot(store);

    const identity = await ensureNodeIdentity(joiner.identityStore);
    const secrets = new RelaySecrets({
      db: joiner.db,
      identity: { nodeIdHex: identity.nodeIdHex, x25519PrivateKey: identity.x25519PrivateKey },
      userIdOf: () => result.userId,
    });
    await secrets.reconcile();

    expect(before).toHaveLength(2);
    expect(await snapshot(store)).toEqual(before);
  });

  test('without set-relays the r3 relay table is persisted as is', async () => {
    const tenant = await makeTenant([ENTRY_A, ENTRY_B]);
    const { result, logs, store } = await joinTenant(tenant);

    expect(result.relayUrls).toEqual([RELAY_A, RELAY_B]);
    expect(await tokenOf(store, RELAY_A)).toEqual(TOKEN_A);
    expect(await tokenOf(store, RELAY_B)).toEqual(TOKEN_B);
    expect(logs).toContain(t('relay.join.alsoConfigured', { urls: RELAY_B }));
  });
});

describe('r3 join with a pinned CA', () => {
  test('a self-signed relay whose CA matches the fingerprint is trusted and pinned', async () => {
    const ca = await createCa({ name: 'relay-ca' });
    const fingerprint = await spkiFingerprint(ca.certPem);
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, {
      caPemByOrigin: { [RELAY_A]: ca.certPem },
    });
    const result = await runRelayJoin(
      parseArgs(['relay', 'join']),
      '',
      joinTokenFor(tenant, fingerprint),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    );
    expect(result.relayUrl).toBe(RELAY_A);
    // CA 必须在任何带令牌的请求之前取回。
    expect(calls[0].path).toBe('/api/tls/ca.crt');
    expect(calls[0].tls).toEqual({ rejectUnauthorized: false });
    expect(calls[0].token).toBeNull();
    for (const call of calls.slice(1)) {
      expect(call.tls).toEqual({ ca: [ca.certPem] });
    }
    const trusted = new RelayCaPinStore(joiner.db).get(RELAY_A);
    expect(trusted?.fingerprint).toBe(fingerprint);
    expect(await spkiFingerprint(trusted?.caPem ?? '')).toBe(fingerprint);
  });

  test('a CA that does not match the fingerprint is refused before the token is sent', async () => {
    const attacker = await createCa({ name: 'attacker' });
    const real = await createCa({ name: 'relay-ca' });
    const fingerprint = await spkiFingerprint(real.certPem);
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, {
      caPemByOrigin: { [RELAY_A]: attacker.certPem },
    });
    await expect(
      runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant, fingerprint), {
        auth: joiner,
        fetcher,
        skipRestart: true,
      })
    ).rejects.toThrow('fingerprint');
    expect(calls.map((call) => call.path)).toEqual(['/api/tls/ca.crt']);
    expect(new RelayCaPinStore(joiner.db).get(RELAY_A)).toBeNull();
    expect(readRelayUplink(joiner).kind).toBe('none');
  });

  test('--ca-fingerprint is used when the token has none', async () => {
    const ca = await createCa({ name: 'relay-ca' });
    const fingerprint = await spkiFingerprint(ca.certPem);
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant, {
      caPemByOrigin: { [RELAY_A]: ca.certPem },
    });
    const result = await runRelayJoin(
      parseArgs(['relay', 'join', '--ca-fingerprint', fingerprint]),
      '',
      joinTokenFor(tenant),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    );
    expect(result.relayUrl).toBe(RELAY_A);
    expect(calls[0].path).toBe('/api/tls/ca.crt');
    expect(new RelayCaPinStore(joiner.db).get(RELAY_A)?.fingerprint).toBe(fingerprint);
  });

  test('--ca-fingerprint matching the token is accepted', async () => {
    const ca = await createCa({ name: 'relay-ca' });
    const fingerprint = await spkiFingerprint(ca.certPem);
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant, {
      caPemByOrigin: { [RELAY_A]: ca.certPem },
    });
    const result = await runRelayJoin(
      parseArgs(['relay', 'join', '--ca-fingerprint', fingerprint]),
      '',
      joinTokenFor(tenant, fingerprint),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    );
    expect(result.relayUrl).toBe(RELAY_A);
    expect(new RelayCaPinStore(joiner.db).get(RELAY_A)?.fingerprint).toBe(fingerprint);
  });

  test('--ca-fingerprint that disagrees with the token is refused before any request', async () => {
    const tokenCa = await createCa({ name: 'token-ca' });
    const flagCa = await createCa({ name: 'flag-ca' });
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    let called = false;
    await expect(
      runRelayJoin(
        parseArgs(['relay', 'join', '--ca-fingerprint', await spkiFingerprint(flagCa.certPem)]),
        '',
        joinTokenFor(tenant, await spkiFingerprint(tokenCa.certPem)),
        {
          auth: joiner,
          fetcher: (async () => {
            called = true;
            return new Response('{}');
          }) as FetchLike,
          skipRestart: true,
        }
      )
    ).rejects.toThrow('ca fingerprint mismatch between --ca-fingerprint and join token');
    expect(called).toBe(false);
  });
});

describe('resolveRelayJoinCaFingerprint', () => {
  test('uses the flag when the token has none; errors when both exist and differ', () => {
    expect(resolveRelayJoinCaFingerprint(undefined, 'ab'.repeat(32))).toBe('ab'.repeat(32));
    expect(resolveRelayJoinCaFingerprint('cd'.repeat(32), undefined)).toBe('cd'.repeat(32));
    expect(resolveRelayJoinCaFingerprint('AB'.repeat(32), 'ab'.repeat(32))).toBe('ab'.repeat(32));
    expect(() => resolveRelayJoinCaFingerprint('ab'.repeat(32), 'cd'.repeat(32))).toThrow(
      'ca fingerprint mismatch between --ca-fingerprint and join token'
    );
  });
});

describe('r3 join without a CA fingerprint', () => {
  test('deletes a stale pin for the relay URL before dialing', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    new RelayCaPinStore(joiner.db).put({
      url: RELAY_A,
      caPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      fingerprint: 'ab'.repeat(32),
    });
    expect(new RelayCaPinStore(joiner.db).get(RELAY_A)).not.toBeNull();
    const { fetcher } = fakeRelay(tenant);
    await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: () => undefined,
    });
    expect(new RelayCaPinStore(joiner.db).get(RELAY_A)).toBeNull();
  });
});

describe('r3 join and the local roles', () => {
  test('a relay,node host keeps its relay role', async () => {
    const previous = process.env.VIBETERM_ROLES;
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth(undefined, 'relay,node');
    const { fetcher } = fakeRelay(tenant);
    try {
      await runRelayJoin(parseArgs(['relay', 'join']), '', joinTokenFor(tenant), {
        auth: joiner,
        fetcher,
        skipRestart: true,
        log: () => undefined,
      });
      expect(process.env.VIBETERM_ROLES).toBe('relay,node');
    } finally {
      if (previous === undefined) process.env.VIBETERM_ROLES = undefined;
      else process.env.VIBETERM_ROLES = previous;
    }
  });
});

describe('relay join --token dispatch', () => {
  test('an r3 token reaches the relay path without needing a url', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { calls, fetcher } = fakeRelay(tenant);
    const token = joinTokenFor(tenant);
    const joined = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', token, '--no-wait']),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    );
    expect(joined.relayUrl).toBe(RELAY_A);
    expect(joined.userId).toBe(tenant.userId);
    expect(calls.some((call) => call.path.endsWith('/redeem'))).toBe(true);
    expect(readRelayUplink(joiner).kind).toBe('relay');
  });

  test('a non-r3 token is refused', async () => {
    const joiner = await openAuth();
    await expect(
      runRelayJoinCommand(parseArgs(['relay', 'join', '--token', 'AAAA']), { auth: joiner })
    ).rejects.toThrow(t('relay.join.failed', { reason: t('relay.join.reason.codeInvalid') }));
  });

  test('--token prints an argv-visibility warning and enrollSas after redeem', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const token = joinTokenFor(tenant);
    const logs: string[] = [];
    const warnings: string[] = [];
    await runRelayJoinCommand(parseArgs(['relay', 'join', '--token', token, '--no-wait']), {
      auth: joiner,
      fetcher,
      skipRestart: true,
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
    });
    expect(warnings).toEqual([t('relay.join.tokenArgvWarning')]);
    const certJson = JSON.parse((await joiner.identityStore.load())?.certificateJson ?? '{}') as {
      certificate?: string;
    };
    expect(logs[0]).toBe(
      t('relay.join.enrollSas', { code: enrollSas(decodeBase64url(certJson.certificate ?? '')) })
    );
  });

  test('--token-stdin reads one line and does not warn', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const token = joinTokenFor(tenant);
    const warnings: string[] = [];
    const joined = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token-stdin', '--no-wait']),
      {
        auth: joiner,
        fetcher,
        skipRestart: true,
        log: () => undefined,
        warn: (line) => warnings.push(line),
        readStdinLine: async () => token,
      }
    );
    expect(joined.relayUrl).toBe(RELAY_A);
    expect(warnings).toEqual([]);
  });

  test('VIBETERM_RELAY_JOIN_TOKEN is accepted without --token', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const token = joinTokenFor(tenant);
    const previous = process.env.VIBETERM_RELAY_JOIN_TOKEN;
    process.env.VIBETERM_RELAY_JOIN_TOKEN = token;
    try {
      const joined = await runRelayJoinCommand(parseArgs(['relay', 'join', '--no-wait']), {
        auth: joiner,
        fetcher,
        skipRestart: true,
        log: () => undefined,
      });
      expect(joined.relayUrl).toBe(RELAY_A);
    } finally {
      if (previous === undefined) delete process.env.VIBETERM_RELAY_JOIN_TOKEN;
      else process.env.VIBETERM_RELAY_JOIN_TOKEN = previous;
    }
  });

  test('positional relay URL plus VIBETERM_RELAY_JOIN_TOKEN is accepted', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const token = joinTokenFor(tenant);
    const previous = process.env.VIBETERM_RELAY_JOIN_TOKEN;
    process.env.VIBETERM_RELAY_JOIN_TOKEN = token;
    try {
      const joined = await runRelayJoinCommand(parseArgs(['relay', 'join', RELAY_A, '--no-wait']), {
        auth: joiner,
        fetcher,
        skipRestart: true,
        log: () => undefined,
      });
      expect(joined.relayUrl).toBe(RELAY_A);
    } finally {
      if (previous === undefined) delete process.env.VIBETERM_RELAY_JOIN_TOKEN;
      else process.env.VIBETERM_RELAY_JOIN_TOKEN = previous;
    }
  });

  test('--token and --token-stdin are mutually exclusive', async () => {
    await expect(
      runRelayJoinCommand(parseArgs(['relay', 'join', '--token', 'r3.x', '--token-stdin']))
    ).rejects.toThrow(
      t('relay.join.failed', {
        reason: 'relay join --token and --token-stdin are mutually exclusive',
      })
    );
  });

  test('a positional url that is not in the token is ignored with a warning', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const { fetcher } = fakeRelay(tenant);
    const token = joinTokenFor(tenant);
    const logs: string[] = [];
    const joined = await runRelayJoinCommand(
      parseArgs(['relay', 'join', 'https://other.example', '--token', token, '--no-wait']),
      {
        auth: joiner,
        fetcher,
        skipRestart: true,
        log: (line) => logs.push(line),
      }
    );
    expect(joined.relayUrl).toBe(RELAY_A);
    expect(logs.some((line) => line.includes('ignored'))).toBe(true);
  });
});

describe('relay join --token waits for approval', () => {
  const NEVER_INTERRUPTED = new AbortController().signal;

  /** 假时钟：每次休眠推进时间，并在第 n 次休眠时触发「现有设备操作」。 */
  function waitIo(onSleep?: (count: number) => Promise<void>): CliIo {
    let current = 1_000_000;
    let count = 0;
    return {
      now: () => current,
      sleep: async (ms) => {
        current += ms;
        count += 1;
        await onSleep?.(count);
      },
      joinPollIntervalMs: 1_000,
      joinWaitTimeoutMs: 3_000,
      interruptSignal: NEVER_INTERRUPTED,
    };
  }

  async function joinCommand(
    tenant: Tenant,
    relay: ReturnType<typeof fakeRelay>,
    extraArgs: string[],
    io: CliIo
  ) {
    const joiner = await openAuth();
    const logs: string[] = [];
    const args = parseArgs(['relay', 'join', '--token', joinTokenFor(tenant), ...extraArgs]);
    const run = () =>
      runRelayJoinCommand(args, {
        auth: joiner,
        fetcher: relay.fetcher,
        skipRestart: true,
        log: (line) => logs.push(line),
        ...io,
      });
    return { joiner, logs, run };
  }

  test('approval arriving on a later poll ends with the success line, after every other line', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const logLength = tenant.keyLog.length;
    const io = waitIo(async (count) => {
      if (count === 2) await admitJoiner(tenant, relay.redeemBodies[0]);
    });
    const { logs, run } = await joinCommand(tenant, relay, [], io);

    const result = await run();

    expect(result.relayUrl).toBe(RELAY_A);
    expect(logs).toHaveLength(5);
    expect(logs[0]).toMatch(/\d{4}-\d{4}/);
    expect(logs[1]).toBe(t('relay.join.relay', { url: RELAY_A, tenantId: TENANT_A }));
    expect(logs[2]).toMatch(/39001\/tcp/);
    expect(logs[3]).toBe(t('relay.join.pending'));
    expect(logs[4]).toBe(t('relay.join.done'));
    expect(relay.keyLogFromSeqs).toEqual([logLength + 1, logLength + 1, logLength + 1]);
  });

  test('approval with the default SIGINT handler removes its listener so the CLI can exit', async () => {
    const beforeSigint = process.listenerCount('SIGINT');
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    let current = 1_000_000;
    const { logs, run } = await joinCommand(tenant, relay, [], {
      now: () => current,
      sleep: async (ms) => {
        current += ms;
        await admitJoiner(tenant, relay.redeemBodies[0]);
      },
      joinPollIntervalMs: 1_000,
      joinWaitTimeoutMs: 5_000,
    });

    await run();

    expect(logs.at(-1)).toBe(t('relay.join.done'));
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
  });

  test('near-expiry join code stops waiting at exp instead of lingering in a stale wait', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    let current = 1_000_000;
    const relay = fakeRelay(tenant, {
      lookupExp: current + 2_000,
      lookupNow: current,
    });
    const { logs, run } = await joinCommand(tenant, relay, [], {
      now: () => current,
      sleep: async (ms) => {
        current += ms;
      },
      joinPollIntervalMs: 1_000,
      joinWaitTimeoutMs: 60_000,
      interruptSignal: NEVER_INTERRUPTED,
    });

    await expect(run()).rejects.toThrow(
      t('relay.join.failed', { reason: t('relay.join.reason.codeExpired') })
    );
    expect(logs.at(-1)).toBe(t('relay.join.pending'));
    expect(relay.keyLogFromSeqs).toHaveLength(3);
  });

  test('a valid join code stays usable under local clock skew when the relay reports now', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relayNow = Date.now();
    // 本机时钟比中继快 30 分钟：仍应按中继剩余有效期正常加入并在批准后成功退出。
    let localNow = relayNow + 30 * 60_000;
    const relay = fakeRelay(tenant, {
      lookupExp: relayNow + 600_000,
      lookupNow: relayNow,
    });
    const { logs, run } = await joinCommand(tenant, relay, [], {
      now: () => localNow,
      sleep: async (ms) => {
        localNow += ms;
        await admitJoiner(tenant, relay.redeemBodies[0]);
      },
      joinPollIntervalMs: 1_000,
      joinWaitTimeoutMs: 60_000,
      interruptSignal: NEVER_INTERRUPTED,
    });

    await run();

    expect(logs.at(-1)).toBe(t('relay.join.done'));
    expect(relay.redeemBodies).toHaveLength(1);
  });

  test('expired join code fails before redeem and never enters pending approval', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relayRejected = fakeRelay(tenant, {
      lookupStatus: 400,
      lookupCode: 'RELAY_ENROLLMENT_EXPIRED',
    });
    const first = await joinCommand(tenant, relayRejected, [], waitIo());
    await expect(first.run()).rejects.toThrow(
      t('relay.join.failed', { reason: t('relay.join.reason.codeExpired') })
    );
    expect(relayRejected.redeemBodies).toHaveLength(0);
    expect(readRelayUplink(first.joiner).kind).toBe('none');
    expect(first.logs).not.toContain(t('relay.join.pending'));

    // 老中继若对已过期记录仍回 200：CLI 在 lookup 阶段直接拒收，绝不 redeem 或进入等待批准。
    const staleLookup = fakeRelay(tenant, { lookupExp: 1_000_000 });
    const second = await joinCommand(tenant, staleLookup, [], waitIo());
    await expect(second.run()).rejects.toThrow(
      t('relay.join.failed', { reason: t('relay.join.reason.codeExpired') })
    );
    expect(staleLookup.redeemBodies).toHaveLength(0);
    expect(readRelayUplink(second.joiner).kind).toBe('none');
    expect(second.logs).not.toContain(t('relay.join.pending'));

    const usedLookup = fakeRelay(tenant, { lookupUsedAt: 999_000 });
    const third = await joinCommand(tenant, usedLookup, [], waitIo());
    await expect(third.run()).rejects.toThrow(
      t('relay.join.failed', { reason: t('relay.join.reason.codeUsed') })
    );
    expect(usedLookup.redeemBodies).toHaveLength(0);
    expect(readRelayUplink(third.joiner).kind).toBe('none');
  });

  test('without approval the command fails after the window and says the request stays valid', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const { logs, run } = await joinCommand(tenant, relay, [], waitIo());

    await expect(run()).rejects.toThrow(
      t('relay.join.failed', {
        reason: t('relay.join.timeout', { minutes: 1, next: t('relay.join.next.auto') }),
      })
    );
    expect(logs.at(-1)).toBe(t('relay.join.pending'));
    expect(relay.keyLogFromSeqs.length).toBeGreaterThan(1);
  });

  test('--no-wait reports the pending state and returns without polling', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    let slept = false;
    const { logs, run } = await joinCommand(tenant, relay, ['--no-wait'], {
      sleep: async () => {
        slept = true;
      },
    });

    const result = await run();

    expect(result.admitted).toBe(false);
    expect(logs.slice(-2)).toEqual([t('relay.join.pending'), t('relay.join.pendingLater')]);
    expect(relay.keyLogFromSeqs).toEqual([]);
    expect(slept).toBe(false);
  });

  test('a node revoked while waiting fails with the revoked reason', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const io = waitIo(async (count) => {
      if (count !== 1) return;
      await admitJoiner(tenant, relay.redeemBodies[0]);
      await revokeJoiner(tenant, relay.redeemBodies[0]);
    });
    const { logs, run } = await joinCommand(tenant, relay, [], io);

    await expect(run()).rejects.toThrow(
      t('relay.join.failed', { reason: t('relay.join.reason.nodeRevoked') })
    );
    expect(logs).not.toContain(t('relay.join.done'));
  });

  test('Ctrl+C stops waiting, prints the note and exits 130 without a failure prefix', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const controller = new AbortController();
    const codes: number[] = [];
    const { logs, run } = await joinCommand(tenant, relay, [], {
      ...waitIo(),
      sleep: async () => controller.abort(),
      interruptSignal: controller.signal,
      setExitCode: (code) => codes.push(code),
    });

    const result = await run();

    expect(result.admitted).toBe(false);
    expect(logs.at(-1)).toBe(t('relay.join.interrupted', { next: t('relay.join.next.auto') }));
    expect(logs.join('\n')).not.toContain('Join failed');
    expect(codes).toEqual([130]);
  });

  test('an already admitted node prints the success line last without polling', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant, { admitOnRedeem: true });
    const { logs, run } = await joinCommand(tenant, relay, [], {});

    const result = await run();

    expect(result.admitted).toBe(true);
    expect(logs[0]).toMatch(/\d{4}-\d{4}/);
    expect(logs[1]).toBe(t('relay.join.relay', { url: RELAY_A, tenantId: TENANT_A }));
    expect(logs.at(-1)).toBe(t('relay.join.done'));
    expect(logs).not.toContain(t('relay.join.pending'));
    expect(relay.keyLogFromSeqs).toEqual([]);
  });

  /** 带安装目录的加入：只有这样才会走重启分支。 */
  async function installedJoin(
    tenant: Tenant,
    relay: ReturnType<typeof fakeRelay>,
    extraArgs: string[],
    io: CliIo
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'vibeterm-relay-restart-'));
    const joiner = await openAuth();
    joiner.installDir = dir;
    joiner.envPath = join(dir, 'app.env');
    await writeFile(joiner.envPath, 'VIBETERM_ROLES=standalone\n');
    const logs: string[] = [];
    let restarts = 0;
    const args = parseArgs(['relay', 'join', '--token', joinTokenFor(tenant), ...extraArgs]);
    const run = () =>
      runRelayJoinCommand(args, {
        auth: joiner,
        fetcher: relay.fetcher,
        enableDirect: async () => ({
          ok: true,
          platformId: 'linux-x64-gnu',
          version: '0.0.0',
          addonPath: '',
          skipped: true,
        }),
        restart: async () => {
          restarts += 1;
        },
        log: (line) => logs.push(line),
        ...io,
      });
    return { logs, run, restarts: () => restarts, cleanup: () => rm(dir, { recursive: true }) };
  }

  test('a restarted service keeps the automatic wording', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const { logs, run, restarts, cleanup } = await installedJoin(tenant, relay, ['--no-wait'], {});
    try {
      await run();
      expect(restarts()).toBe(1);
      expect(logs.slice(-2)).toEqual([t('relay.join.pending'), t('relay.join.pendingLater')]);
    } finally {
      await cleanup();
    }
  });

  test('--no-restart with --no-wait tells the user to restart, and says it only once', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const args = ['--no-restart', '--no-wait'];
    const { logs, run, restarts, cleanup } = await installedJoin(tenant, relay, args, {});
    try {
      await run();
      expect(restarts()).toBe(0);
      expect(logs.slice(-2)).toEqual([
        t('relay.join.pending'),
        t('relay.join.pendingLaterRestart'),
      ]);
      expect(logs.filter((line) => /restart/i.test(line))).toHaveLength(1);
      expect(logs.join('\n')).not.toContain('skipped service restart');
    } finally {
      await cleanup();
    }
  });

  test('a join url placed after --no-wait still skips waiting', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const args = ['--no-wait', RELAY_A, '--no-restart'];
    const { logs, run, cleanup } = await installedJoin(tenant, relay, args, {});
    try {
      await run();
      expect(logs.at(-1)).toBe(t('relay.join.pendingLaterRestart'));
      expect(relay.keyLogFromSeqs).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  test('approval without a restarted service ends with the restart instruction', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const io = waitIo(async (count) => {
      if (count === 1) await admitJoiner(tenant, relay.redeemBodies[0]);
    });
    const { logs, run, cleanup } = await installedJoin(tenant, relay, ['--no-restart'], io);
    try {
      await run();
      expect(logs.at(-1)).toBe(t('relay.join.doneRestart'));
      expect(logs).not.toContain(t('relay.join.done'));
    } finally {
      await cleanup();
    }
  });

  test('an already admitted node without a restarted service ends with the restart instruction', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant, { admitOnRedeem: true });
    const { logs, run, cleanup } = await installedJoin(tenant, relay, ['--no-restart'], {});
    try {
      await run();
      expect(logs.at(-1)).toBe(t('relay.join.doneRestart'));
    } finally {
      await cleanup();
    }
  });

  test('the timeout and the interrupt note do not promise an automatic join', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const relay = fakeRelay(tenant);
    const timedOut = await installedJoin(tenant, relay, ['--no-restart'], waitIo());
    try {
      await expect(timedOut.run()).rejects.toThrow(
        t('relay.join.failed', {
          reason: t('relay.join.timeout', { minutes: 1, next: t('relay.join.next.restart') }),
        })
      );
    } finally {
      await timedOut.cleanup();
    }

    const controller = new AbortController();
    const interrupted = await installedJoin(tenant, fakeRelay(tenant), ['--no-restart'], {
      ...waitIo(),
      sleep: async () => controller.abort(),
      interruptSignal: controller.signal,
      setExitCode: () => undefined,
    });
    try {
      await interrupted.run();
      expect(interrupted.logs.at(-1)).toBe(
        t('relay.join.interrupted', { next: t('relay.join.next.restart') })
      );
    } finally {
      await interrupted.cleanup();
    }
  });
});

describe('relay join failure reporting', () => {
  async function failure(fetcher: FetchLike): Promise<Error> {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    return await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    ).then(
      () => {
        throw new Error('join unexpectedly succeeded');
      },
      (error: Error) => error
    );
  }

  test('a stale join code after a device-list change is reported as such', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const { fetcher } = fakeRelay(tenant, {
      redeemStatus: 401,
      redeemCode: 'RELAY_JOIN_CODE_STALE',
    });
    const joiner = await openAuth();
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    ).catch((caught) => caught);

    expect(error.message).toBe(
      t('relay.join.failed', { reason: t('relay.join.reason.joinCodeStale') })
    );
    expect(error.message.match(/Join failed/g)).toHaveLength(1);
    expect(error.cause).toMatchObject({ name: 'RelayApiError', code: 'RELAY_JOIN_CODE_STALE' });
  });

  test('a used join code becomes one prefixed human-readable line, with the cause kept', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const { fetcher } = fakeRelay(tenant, { redeemStatus: 409 });
    const joiner = await openAuth();
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    ).catch((caught) => caught);

    expect(error.message).toBe(t('relay.join.failed', { reason: t('relay.join.reason.codeUsed') }));
    expect(error.message.match(/Join failed/g)).toHaveLength(1);
    expect(error.cause).toMatchObject({ name: 'RelayApiError', code: 'RELAY_ENROLLMENT_USED' });
  });

  test('an unmapped redeem rejection prints the relay error once, behind one prefix', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const { fetcher } = fakeRelay(tenant, { redeemStatus: 400, redeemCode: 'RELAY_BAD_POP' });
    const joiner = await openAuth();
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    ).catch((caught) => caught);

    expect(error.message).toBe(
      t('relay.join.failed', { reason: 'relay redeem failed: HTTP 400 RELAY_BAD_POP' })
    );
    expect(error.message).not.toContain('relay join failed');
    expect(error.cause).toMatchObject({ name: 'RelayApiError', code: 'RELAY_BAD_POP' });
  });

  test('a rate limited relay is reported as such', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const { fetcher } = fakeRelay(tenant, { redeemStatus: 429, redeemCode: 'RELAY_RATE_LIMITED' });
    const joiner = await openAuth();
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
    ).catch((caught) => caught);
    expect(error.message).toBe(
      t('relay.join.failed', { reason: t('relay.join.reason.rateLimited') })
    );
  });

  test('the prefix and reason follow the CLI language', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const { fetcher } = fakeRelay(tenant, { redeemStatus: 409 });
    const joiner = await openAuth();
    setLang('zh-CN');
    try {
      const error = await runRelayJoinCommand(
        parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
        { auth: joiner, fetcher, skipRestart: true, log: () => undefined }
      ).catch((caught) => caught);
      expect(error.message).toBe('加入失败：加入码已被使用，请重新生成加入码');
    } finally {
      setLang('en');
    }
  });

  test('an unreachable relay is reported as such', async () => {
    const error = await failure(async () => {
      throw new TypeError('Unable to connect');
    });
    expect(error.message).toBe(
      t('relay.join.failed', { reason: t('relay.join.reason.unreachable') })
    );
  });

  test('a programming TypeError is not reported as network trouble', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const cause = new TypeError("undefined is not an object (evaluating 'x.y')");
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant)]),
      {
        auth: joiner,
        fetcher: fakeRelay(tenant).fetcher,
        skipRestart: true,
        log: () => undefined,
        now: () => {
          throw cause;
        },
      }
    ).catch((caught) => caught);
    expect(error.message).toBe(t('relay.join.failed', { reason: cause.message }));
  });

  test('an unrecognised failure keeps its raw message behind the prefix', async () => {
    const tenant = await makeTenant([ENTRY_A]);
    const joiner = await openAuth();
    const error = await runRelayJoinCommand(
      parseArgs(['relay', 'join', '--token', joinTokenFor(tenant), '--tenant', 'x']),
      { auth: joiner }
    ).catch((caught) => caught);
    expect(error.message).toBe(
      t('relay.join.failed', {
        reason: 'relay join --token and --tenant/--password are mutually exclusive',
      })
    );
  });
});
