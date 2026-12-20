import { describe, expect, test } from 'bun:test';
import {
  bytesToHex,
  canonicalPublicUrl,
  createEnrollment,
  createNodeCertificate,
  decodeBase64url,
  decodeCertificate,
  decodeMetaKeyPayload,
  decodeSetRelaysPayload,
  encodeBase64url,
  encodeRotateRootKeepPayload,
  generateEd25519KeyPair,
  generateKdfParams,
  generateX25519KeyPair,
  hostFromUrl,
  rootKeyFromSeed,
  wrapEntryFromBytes,
} from '@vibeterm/shared/auth';
import { RELAY_TOKEN_HEADER } from '@vibeterm/shared/http/mesh-headers';
import {
  findWrapEntry,
  generateTenantKey,
  signRelayEnrollProof,
  unwrapKeyForNode,
} from '@vibeterm/shared/relay';
import { nodeSessionCookieName } from '../auth/cookies';
import { KeyLogStore } from '../auth/key-log-store';
import { ensureNodeIdentity } from '../auth/node-identity-service';
import { NodeIdentityStore } from '../auth/node-identity-store';
import { NodeSessionStore } from '../auth/node-session-store';
import { createMigratedAuthDb } from '../auth/test-db';
import { UserKeyService } from '../auth/user-key-service';
import { UserStore } from '../auth/user-store';
import { MESH_VIA_SELF, setMeshRequestContext } from './mesh-deps';
import type { RelayDialContext } from './relay-dial';
import { acceptRelayEnrollRedeemed } from './relay-node-list';
import { buildSetRelaysPayload, listRelayNodeKeys } from './relay-payloads';
import { RelayRoutes, type RelayUplinkView } from './relay-routes';
import { RelaySecrets } from './relay-secrets';
import { RelayUplinkClient } from './relay-uplink-client';
import { waitUntil } from './test-support';

const RELAY_URL = 'https://relay.example';
const RELAY_URL_2 = 'https://relay-2.example';
const RELAY_URL_3 = 'https://relay-3.example';
const TENANT_ID = 'ef'.repeat(16);
const TENANT_ID_2 = '12'.repeat(16);

async function boot(
  opts: {
    fetchImpl?: typeof fetch;
    standalone?: boolean;
    localAuthEffective?: boolean;
    dial?: RelayDialContext;
    enrollmentFanoutTimeoutMs?: number;
    switchTimeoutMs?: number;
    now?: () => number;
    uplink?: Partial<RelayUplinkView>;
  } = {}
) {
  const { db, close } = createMigratedAuthDb();
  const userStore = new UserStore(db);
  const nodeSessionStore = new NodeSessionStore(db);
  const service = new UserKeyService({
    db,
    userStore,
    keyLogStore: new KeyLogStore(db),
    nodeSessionStore,
  });
  const identity = await ensureNodeIdentity(new NodeIdentityStore(db));
  const user = await service.bootstrapUserWithSelfAdmit({
    username: 'relay-routes',
    password: 'relay-routes-pass',
    identity,
  });
  const secrets = new RelaySecrets({
    db,
    identity: { nodeIdHex: identity.nodeIdHex, x25519PrivateKey: identity.x25519PrivateKey },
    userIdOf: () => user.userId,
  });
  const routes = new RelayRoutes({
    session: {
      roles: opts.standalone ? { node: false, relay: false } : { node: true, relay: false },
      nodeSessionStore,
      ...(opts.standalone ? { localAuthEffective: () => opts.localAuthEffective !== false } : {}),
    },
    nodeId: identity.nodeIdHex,
    userStore,
    keyLogService: service,
    secrets,
    uplink: {
      liveClient: () => null,
      attachedUplink: () => null,
      reconfigure: async () => {},
      candidates: () => [],
      switchTo: async () => ({ ok: true as const }),
      ...opts.uplink,
    },
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.dial ? { dial: opts.dial } : {}),
    ...(opts.enrollmentFanoutTimeoutMs !== undefined
      ? { enrollmentFanoutTimeoutMs: opts.enrollmentFanoutTimeoutMs }
      : {}),
    ...(opts.switchTimeoutMs !== undefined ? { switchTimeoutMs: opts.switchTimeoutMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const issueCookie = () => {
    const session = nodeSessionStore.issue({
      userId: user.userId,
      viaNodeId: MESH_VIA_SELF,
      sessPublicKey: new Uint8Array(32).fill(1),
      delegationMethod: 'root',
      now: Date.now(),
    });
    return `${nodeSessionCookieName(MESH_VIA_SELF)}=${session.sid}`;
  };
  let cookie = issueCookie();
  const reissueSession = () => {
    cookie = issueCookie();
  };
  const call = async (path: string, init?: RequestInit) => {
    const req = new Request(`http://localhost${path}`, {
      ...init,
      headers: { ...(init?.headers ?? {}), cookie },
    });
    const res = await routes.handle(req, new URL(req.url).pathname);
    if (!res) throw new Error(`no route for ${path}`);
    return res;
  };
  return { db, close, userStore, service, identity, user, secrets, routes, call, reissueSession };
}

async function configureRelays(
  b: Awaited<ReturnType<typeof boot>>,
  urls: string[],
  tenantIds: string[] = []
) {
  const logKey = generateTenantKey();
  const metaKey = generateTenantKey();
  const applied = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
    type: 'set-relays',
    payload: await buildSetRelaysPayload({
      relays: urls.map((url, index) => ({
        url,
        tenantId: tenantIds[index] ?? TENANT_ID,
        token: new Uint8Array(32).fill(6),
        priority: index,
      })),
      logKey,
      metaKey,
      metaEpoch: 1,
      nodes: listRelayNodeKeys(b.userStore, b.user.userId),
    }),
  });
  expect(applied.ok).toBe(true);
  await b.secrets.reconcile();
  return { logKey, metaKey };
}

/** 造一台真成员：证书能被 `listRelayNodeKeys` 解开，但当前世代的 `meta-key` 没封给它。 */
async function addUncoveredMember(b: Awaited<ReturnType<typeof boot>>, seed: number) {
  const enrollment = await createEnrollment(b.user.rootKey, {
    uid: b.user.userId,
    rootEpoch: b.user.rootEpoch,
    now: Date.now(),
    ttlMs: 600_000,
  });
  const ed = generateEd25519KeyPair();
  const x = generateX25519KeyPair();
  const cert = createNodeCertificate(enrollment.enrollSk, {
    uid: b.user.userId,
    edPk: ed.publicKey,
    x25519Pk: x.publicKey,
    enrollPk: enrollment.enrollPk,
    now: Date.now(),
    nodeId: new Uint8Array(16).fill(seed),
  });
  const nodeId = bytesToHex(decodeCertificate(cert.certificateBytes).node_id);
  b.userStore.upsertCert({
    nodeId,
    userId: b.user.userId,
    admitRecordSeq: 5,
    certificateBytes: cert.certificateBytes,
    certSig: cert.certSig,
    authorizationBytes: enrollment.authorizationBytes,
    authorizationSig: enrollment.authorizationSig,
  });
  return nodeId;
}

async function configureRelay(b: Awaited<ReturnType<typeof boot>>) {
  return configureRelays(b, [RELAY_URL]);
}

describe('RelayRoutes', () => {
  test('status 在未接入时回答 none，接入后变 relay', async () => {
    const b = await boot();
    try {
      const before = (await (await b.call('/api/mesh/relay/status')).json()) as {
        mode: string;
        relays: unknown[];
      };
      expect(before.mode).toBe('none');
      expect(before.relays).toEqual([]);

      await configureRelay(b);
      const after = (await (await b.call('/api/mesh/relay/status')).json()) as {
        mode: string;
        tenantId: string;
        metaEpoch: number;
        relays: Array<{ url: string; priority: number; kicked: boolean }>;
        reauthRequired: boolean;
        readmitPending: number;
        awaitingToken: boolean;
      };
      expect(after.mode).toBe('relay');
      expect(after.tenantId).toBe(TENANT_ID);
      expect(after.metaEpoch).toBe(1);
      expect(after.relays).toEqual([
        {
          url: canonicalPublicUrl(RELAY_URL),
          tenantId: TENANT_ID,
          priority: 0,
          online: false,
          attached: false,
          role: null,
          rttMs: null,
          peersOnline: null,
          turn: null,
          lastError: null,
          lastErrorCode: null,
          lastErrorAt: null,
          kicked: false,
          kickedReason: null,
          enrollPassword: { known: false },
        },
      ] as never);
      expect(after.reauthRequired).toBe(false);
      expect(after.awaitingToken).toBe(false);
      expect(after.readmitPending).toBe(0);
    } finally {
      b.close();
    }
  });

  test('status 列出没被当前世代 K_meta 封到的成员（成员密钥未送达）', async () => {
    const b = await boot();
    try {
      await configureRelay(b);
      const clean = (await (await b.call('/api/mesh/relay/status')).json()) as {
        metaKeyLagging: unknown[];
      };
      expect(clean.metaKeyLagging).toEqual([]);

      // 只签了 admit-node、没跟上 meta-key 的那台：证书在成员表里，却不在封装条目里。
      const newNodeId = '5a'.repeat(16);
      b.userStore.upsertCert({
        nodeId: newNodeId,
        userId: b.user.userId,
        admitRecordSeq: 5,
        certificateBytes: new Uint8Array(0),
        certSig: new Uint8Array(0),
        authorizationBytes: new Uint8Array(0),
        authorizationSig: new Uint8Array(0),
      });
      const lagging = (await (await b.call('/api/mesh/relay/status')).json()) as {
        metaKeyLagging: Array<{ nodeId: string; name: string | null; admitSeq: number }>;
      };
      expect(lagging.metaKeyLagging).toEqual([
        { nodeId: newNodeId, name: null, since: null, admitSeq: 5 },
      ] as never);
    } finally {
      b.close();
    }
  });

  test('status 在线旧令牌成员等待换代，不标记重新认证', async () => {
    const client = Object.assign(Object.create(RelayUplinkClient.prototype), {
      state: 'online',
      awaitingToken: true,
      nodesViaRelay: 1,
      quota: null,
      heartbeat: { rttMs: null },
      keyLog: { skipped: 0, blockedSeq: null, caughtUp: true },
    }) as RelayUplinkClient;
    const b = await boot({
      uplink: {
        liveClient: () => client,
        attachedUplink: () => ({
          publicUrl: canonicalPublicUrl(RELAY_URL),
          since: 1,
        }),
      },
    });
    try {
      await configureRelay(b);
      const current = async () => (await b.call('/api/mesh/relay/status')).json();
      expect(await current()).toMatchObject({
        awaitingToken: true,
        reauthRequired: false,
        relays: [{ online: true, kicked: false, kickedReason: null }],
      });
      client.awaitingToken = false;
      expect(await current()).toMatchObject({ awaitingToken: false, reauthRequired: false });
    } finally {
      b.close();
    }
  });

  test('status 的 tenantId 与主中继同一行，多中继各行带自己的租户编号', async () => {
    const client = Object.assign(Object.create(RelayUplinkClient.prototype), {
      state: 'online',
      awaitingToken: false,
      nodesViaRelay: 1,
      quota: null,
      heartbeat: { rttMs: null },
      keyLog: { skipped: 0, blockedSeq: null, caughtUp: true },
    }) as RelayUplinkClient;
    const b = await boot({
      uplink: {
        liveClient: () => client,
        attachedUplink: () => ({ publicUrl: canonicalPublicUrl(RELAY_URL_2), since: 1 }),
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2], [TENANT_ID, TENANT_ID_2]);
      const body = (await (await b.call('/api/mesh/relay/status')).json()) as {
        tenantId: string;
        relays: Array<{ url: string; tenantId: string; role: string | null }>;
      };
      expect(body.tenantId).toBe(TENANT_ID_2);
      expect(body.relays.map((row) => [row.url, row.tenantId, row.role])).toEqual([
        [canonicalPublicUrl(RELAY_URL), TENANT_ID, null],
        [canonicalPublicUrl(RELAY_URL_2), TENANT_ID_2, 'primary'],
      ]);
    } finally {
      b.close();
    }
  });

  test('status 没有挂上任何中继时 tenantId 取 priority 最小的一行', async () => {
    const b = await boot();
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2], [TENANT_ID, TENANT_ID_2]);
      const body = (await (await b.call('/api/mesh/relay/status')).json()) as { tenantId: string };
      expect(body.tenantId).toBe(TENANT_ID);
    } finally {
      b.close();
    }
  });

  test('status 被改密踢出且离线时同时标记等待令牌与重新认证', async () => {
    const b = await boot();
    try {
      await configureRelay(b);
      b.secrets.store.markKicked(canonicalPublicUrl(RELAY_URL), true, 'password_rotated');
      const response = await b.call('/api/mesh/relay/status');
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        awaitingToken: true,
        reauthRequired: true,
        relays: [
          { online: false, attached: false, kicked: true, kickedReason: 'password_rotated' },
        ],
      });
    } finally {
      b.close();
    }
  });

  test('status 未挂上的中继行暴露 candidate lastError', async () => {
    const url = canonicalPublicUrl(RELAY_URL);
    const url2 = canonicalPublicUrl(RELAY_URL_2);
    const b = await boot({
      uplink: {
        attachedUplink: () => ({
          publicUrl: url,
          since: 1,
        }),
        liveClient: () => ({ lastConnectError: { reason: 'bad-token', at: 99 } }) as never,
        candidates: () => [
          { publicUrl: url, lastError: 'stale-pool', lastErrorAt: 1 },
          { publicUrl: url2, lastError: 'member-epoch_mismatch', lastErrorAt: 42 },
        ],
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const body = (await (await b.call('/api/mesh/relay/status')).json()) as {
        relays: Array<{
          url: string;
          attached: boolean;
          lastError: string | null;
          lastErrorAt: number | null;
        }>;
      };
      expect(
        body.relays.map((row) => ({
          url: row.url,
          attached: row.attached,
          lastError: row.lastError,
          lastErrorAt: row.lastErrorAt,
        }))
      ).toEqual([
        { url, attached: true, lastError: 'bad-token', lastErrorAt: 99 },
        { url: url2, attached: false, lastError: 'member-epoch_mismatch', lastErrorAt: 42 },
      ]);
    } finally {
      b.close();
    }
  });

  test('status 对未挂上的行把 heartbeat-lost / kicked 标成稳定码', async () => {
    const url = canonicalPublicUrl(RELAY_URL);
    const url2 = canonicalPublicUrl(RELAY_URL_2);
    const b = await boot({
      uplink: {
        attachedUplink: () => null,
        liveClient: () => null,
        candidates: () => [
          { publicUrl: url, lastError: 'missed-pong', lastErrorAt: 5 },
          { publicUrl: url2, lastError: 'kicked:password_rotated', lastErrorAt: 6 },
        ],
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const body = (await (await b.call('/api/mesh/relay/status')).json()) as {
        relays: Array<{ url: string; lastError: string | null; lastErrorCode: string | null }>;
      };
      expect(body.relays).toEqual([
        expect.objectContaining({ url, lastError: 'missed-pong', lastErrorCode: 'heartbeat-lost' }),
        expect.objectContaining({
          url: url2,
          lastError: 'kicked:password_rotated',
          lastErrorCode: 'kicked',
        }),
      ]);
    } finally {
      b.close();
    }
  });

  test('readmit/prepare lists stale certs and enroll refuses before contacting the relay', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          tenant_id: TENANT_ID,
          token: encodeBase64url(new Uint8Array(32).fill(8)),
          password_epoch: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const b = await boot({ fetchImpl });
    try {
      const fresh = (await (await b.call('/api/mesh/relay/readmit/prepare')).json()) as {
        rootEpoch: number;
        entries: unknown[];
      };
      expect(fresh.entries).toEqual([]);
      const statusFresh = (await (await b.call('/api/mesh/relay/status')).json()) as {
        readmitPending: number;
      };
      expect(statusFresh.readmitPending).toBe(0);

      const newRoot = rootKeyFromSeed(new Uint8Array(32).fill(12));
      const rotated = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
        type: 'rotate-root-keep',
        payload: encodeRotateRootKeepPayload({
          root_public_key: newRoot.publicKey,
          kdf_params: generateKdfParams(),
          totp: null,
        }),
      });
      expect(rotated.ok).toBe(true);
      expect((await b.call('/api/mesh/relay/readmit/prepare')).status).toBe(401);
      b.reissueSession();
      const user = b.userStore.getById(b.user.userId);
      if (!user) throw new Error('missing user');
      const prepared = (await (await b.call('/api/mesh/relay/readmit/prepare')).json()) as {
        rootEpoch: number;
        entries: Array<{
          nodeId: string;
          admitSeq: number;
          admitRootEpoch: number;
          authorization_bytes: string;
          certificate_bytes: string;
          cert_sig: string;
        }>;
      };
      expect(prepared.rootEpoch).toBe(user.rootEpoch);
      expect(prepared.entries).toHaveLength(1);
      expect(prepared.entries[0]?.nodeId).toBe(b.identity.nodeIdHex);
      expect(prepared.entries[0]?.admitRootEpoch).toBeLessThan(prepared.rootEpoch);
      const statusStale = (await (await b.call('/api/mesh/relay/status')).json()) as {
        readmitPending: number;
      };
      expect(statusStale.readmitPending).toBe(1);

      const material = (await (
        await b.call('/api/mesh/relay/enroll/proof-material', {
          method: 'POST',
          body: JSON.stringify({ url: RELAY_URL }),
        })
      ).json()) as { relayHost: string; ts: number };
      const proof = signRelayEnrollProof(newRoot, {
        relayHost: material.relayHost,
        ts: material.ts,
      });
      const enrolled = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
        }),
      });
      expect(enrolled.status).toBe(409);
      expect(await enrolled.json()).toEqual({ code: 'readmit_required', count: 1 });
      expect(calls).toHaveLength(0);

      b.userStore.markCertRevoked(b.identity.nodeIdHex, 9);
      const afterRevoke = (await (await b.call('/api/mesh/relay/readmit/prepare')).json()) as {
        entries: unknown[];
      };
      expect(afterRevoke.entries).toEqual([]);
    } finally {
      b.close();
    }
  });

  test('未登录返回 401', async () => {
    const b = await boot();
    try {
      const req = new Request('http://localhost/api/mesh/relay/status');
      const res = await b.routes.handle(req, '/api/mesh/relay/status');
      expect(res).not.toBeNull();
      expect((await res!).status).toBe(401);
    } finally {
      b.close();
    }
  });

  test('POST /resolve 需要 node-session，登录后按候选端口探测', async () => {
    const b = await boot({
      fetchImpl: (async (input: unknown) => {
        const url = new URL(String(input));
        if (url.port === '13443' && url.pathname === '/api/relay/health') {
          return Response.json({ ok: true });
        }
        throw new Error('connection refused');
      }) as typeof fetch,
    });
    try {
      const anonymous = await b.routes.handle(
        new Request('http://localhost/api/mesh/relay/resolve', {
          method: 'POST',
          body: JSON.stringify({ url: RELAY_URL }),
        }),
        '/api/mesh/relay/resolve'
      );
      expect((await anonymous!).status).toBe(401);

      const res = await b.call('/api/mesh/relay/resolve', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { url: string; port: number; explicit: boolean };
      expect(body.url).toBe(`${RELAY_URL}:13443`);
      expect(body.port).toBe(13443);
      expect(body.explicit).toBe(false);
    } finally {
      b.close();
    }
  });

  test('proof-material + enroll 产出可解码的 set-relays payload', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          tenant_id: TENANT_ID,
          token: encodeBase64url(new Uint8Array(32).fill(8)),
          password_epoch: 3,
          passwordVerified: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const b = await boot({ fetchImpl });
    try {
      const material = (await (
        await b.call('/api/mesh/relay/enroll/proof-material', {
          method: 'POST',
          body: JSON.stringify({ url: RELAY_URL }),
        })
      ).json()) as { relayHost: string; ts: number; rootPublicKey: string };
      expect(material.relayHost).toBe(hostFromUrl(RELAY_URL));
      expect(decodeBase64url(material.rootPublicKey)).toEqual(b.user.rootPublicKey);

      const proof = signRelayEnrollProof(b.user.rootKey, {
        relayHost: material.relayHost,
        ts: material.ts,
      });
      const res = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          password: 'hunter2',
          proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        tenantId: string;
        token: string;
        passwordEpoch: number;
        payload: string;
        payloadHash: string;
        metaEpoch: number;
      };
      expect(body.tenantId).toBe(TENANT_ID);
      expect(body.passwordEpoch).toBe(3);
      expect(calls[0]?.url).toBe(`${RELAY_URL}/api/relay/enroll`);
      expect(calls[0]?.body.password).toBe('hunter2');
      expect(calls[0]?.body.proof).toEqual({
        bytes: encodeBase64url(proof.bytes),
        sig: encodeBase64url(proof.sig),
      });
      expect(calls[0]?.body.root_public_key).toBe(encodeBase64url(b.user.rootPublicKey));

      const payload = decodeSetRelaysPayload(decodeBase64url(body.payload));
      expect(payload.mode).toBe('ordered');
      expect(payload.relays).toHaveLength(1);
      expect(bytesToHex(payload.relays[0]?.tenant_id ?? new Uint8Array())).toBe(TENANT_ID);
      expect(payload.relays[0]?.url).toBe(canonicalPublicUrl(RELAY_URL));
      expect(payload.log_key).toHaveLength(1);
      expect(payload.meta_key.epoch).toBe(1);

      // 本节点能用自己的 x25519 私钥解出封装的密钥
      const entry = wrapEntryFromBytes(payload.meta_key.entries[0]!);
      const metaKey = await unwrapKeyForNode({
        entry,
        nodeX25519Sk: b.identity.x25519PrivateKey,
      });
      expect(metaKey.byteLength).toBe(32);

      // 签名落账后 reconcile 能拿到同一把 K_meta
      const applied = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
        type: 'set-relays',
        payload: decodeBase64url(body.payload),
      });
      expect(applied.ok).toBe(true);
      const result = await b.secrets.reconcile();
      expect(result.kind).toBe('relay');
      expect(await b.secrets.metaKey(1)).toEqual(metaKey);
      expect(b.secrets.store.hasEnrollPassword(canonicalPublicUrl(RELAY_URL))).toBe(true);
      expect(await b.secrets.store.getEnrollPassword(canonicalPublicUrl(RELAY_URL))).toBe(
        'hunter2'
      );
      expect(b.secrets.store.getEnrollPasswordEpoch(canonicalPublicUrl(RELAY_URL))).toBe(3);
    } finally {
      b.close();
    }
  });

  test('enroll 仅在 passwordVerified 时落库；未设口令则存 null', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          tenant_id: TENANT_ID,
          token: encodeBase64url(new Uint8Array(32).fill(8)),
          password_epoch: 0,
          passwordVerified: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as unknown as typeof fetch;
    const b = await boot({ fetchImpl });
    try {
      const proof = signRelayEnrollProof(b.user.rootKey, {
        relayHost: hostFromUrl(RELAY_URL),
        ts: Date.now(),
      });
      const res = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          password: 'bogus-secret',
          proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
        }),
      });
      expect(res.status).toBe(200);
      expect(b.secrets.store.hasEnrollPassword(canonicalPublicUrl(RELAY_URL))).toBe(false);
      expect(await b.secrets.store.getEnrollPassword(canonicalPublicUrl(RELAY_URL))).toBeNull();
    } finally {
      b.close();
    }
  });

  test('已接入时 enroll 带上本机令牌哈希；中继回 token_unchanged 则沿用旧令牌', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ tenant_id: TENANT_ID, token: null, token_unchanged: true }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const b = await boot({ fetchImpl });
    try {
      await configureRelay(b);
      const proof = signRelayEnrollProof(b.user.rootKey, {
        relayHost: hostFromUrl(RELAY_URL),
        ts: Date.now(),
      });
      const res = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
        }),
      });
      expect(res.status).toBe(200);
      expect(String(calls[0]?.body.known_token_hash)).toMatch(/^[0-9a-f]{64}$/);
      const body = (await res.json()) as { token: string; payload: string };
      // 令牌没换：响应与 set-relays 都用本机已存的那一份
      expect(decodeBase64url(body.token)).toEqual(new Uint8Array(32).fill(6));
      const payload = decodeSetRelaysPayload(decodeBase64url(body.payload));
      expect(payload.relays[0]?.token).toEqual(new Uint8Array(32).fill(6));
    } finally {
      b.close();
    }
  });

  test('resend-token/prepare 按当前中继表重签一条 set-relays', async () => {
    const b = await boot();
    try {
      await configureRelay(b);
      const res = await b.call('/api/mesh/relay/resend-token/prepare', { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        payload: string;
        metaEpoch: number;
        nodes: number;
        requireRelayAck: boolean;
      };
      expect(body.metaEpoch).toBe(1);
      expect(body.nodes).toBe(1);
      expect(body.requireRelayAck).toBe(true);
      const payload = decodeSetRelaysPayload(decodeBase64url(body.payload));
      expect(payload.relays).toHaveLength(1);
      expect(payload.relays[0]?.url).toBe(canonicalPublicUrl(RELAY_URL));
      expect(payload.relays[0]?.token).toEqual(new Uint8Array(32).fill(6));
      expect(payload.meta_key.epoch).toBe(1);
    } finally {
      b.close();
    }
  });

  test('enroll 拒绝伪造的根签名 proof', async () => {
    const b = await boot({
      fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    });
    try {
      const res = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          proof: {
            bytes: encodeBase64url(new Uint8Array(16).fill(1)),
            sig: encodeBase64url(new Uint8Array(64)),
          },
        }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()) as { code: string }).toMatchObject({ code: 'BAD_PROOF' });
    } finally {
      b.close();
    }
  });

  test('leave/prepare 产出空 relays 的 set-relays', async () => {
    const b = await boot();
    try {
      await configureRelay(b);
      const body = (await (
        await b.call('/api/mesh/relay/leave/prepare', { method: 'POST' })
      ).json()) as { payload: string; metaEpoch: number };
      const payload = decodeSetRelaysPayload(decodeBase64url(body.payload));
      expect(payload.relays).toEqual([]);
      expect(payload.log_key).toEqual([]);
      expect(body.metaEpoch).toBe(1);

      const applied = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
        type: 'set-relays',
        payload: decodeBase64url(body.payload),
      });
      expect(applied.ok).toBe(true);
      expect((await b.secrets.reconcile()).kind).toBe('none');
    } finally {
      b.close();
    }
  });

  test('remove/prepare 摘掉一条中继并把优先级重排成 0..n-1', async () => {
    const b = await boot();
    try {
      const { metaKey } = await configureRelays(b, [RELAY_URL, RELAY_URL_2, RELAY_URL_3]);
      const res = await b.call('/api/mesh/relay/remove/prepare', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { payload: string; metaEpoch: number };
      // 世代不变：剩下的中继继续用同一把 K_meta，摘一条不是轮换。
      expect(body.metaEpoch).toBe(1);
      const payload = decodeSetRelaysPayload(decodeBase64url(body.payload));
      expect(payload.relays.map((relay) => relay.url)).toEqual([
        canonicalPublicUrl(RELAY_URL),
        canonicalPublicUrl(RELAY_URL_3),
      ]);
      expect(payload.relays.map((relay) => relay.priority)).toEqual([0, 1]);
      expect(payload.meta_key.epoch).toBe(1);
      expect(payload.log_key).toHaveLength(1);
      const unwrapped = await unwrapKeyForNode({
        entry: wrapEntryFromBytes(payload.meta_key.entries[0]!),
        nodeX25519Sk: b.identity.x25519PrivateKey,
      });
      expect(unwrapped).toEqual(metaKey);

      const applied = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
        type: 'set-relays',
        payload: decodeBase64url(body.payload),
      });
      expect(applied.ok).toBe(true);
      await b.secrets.reconcile();
      expect(b.secrets.relayRows().map((row) => row.url)).toEqual([
        canonicalPublicUrl(RELAY_URL),
        canonicalPublicUrl(RELAY_URL_3),
      ]);
    } finally {
      b.close();
    }
  });

  test('remove/prepare 不认的地址 404，最后一条 409，未配置中继 409', async () => {
    const b = await boot();
    try {
      const unconfigured = await b.call('/api/mesh/relay/remove/prepare', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL }),
      });
      expect(unconfigured.status).toBe(409);
      expect((await unconfigured.json()) as { code: string }).toMatchObject({
        code: 'RELAY_NOT_CONFIGURED',
      });

      await configureRelay(b);
      const last = await b.call('/api/mesh/relay/remove/prepare', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL }),
      });
      expect(last.status).toBe(409);
      expect((await last.json()) as { code: string }).toMatchObject({ code: 'RELAY_LAST' });

      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const missing = await b.call('/api/mesh/relay/remove/prepare', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_3 }),
      });
      expect(missing.status).toBe(404);
      expect((await missing.json()) as { code: string }).toMatchObject({
        code: 'RELAY_NOT_FOUND',
      });

      const bad = await b.call('/api/mesh/relay/remove/prepare', {
        method: 'POST',
        body: JSON.stringify({ url: 'not a url' }),
      });
      expect(bad.status).toBe(400);
    } finally {
      b.close();
    }
  });

  test('enroll 透传中继 { error: { code } } 形状里的错误码', async () => {
    const b = await boot({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ error: { code: 'RELAY_PASSWORD_INVALID', message: 'nope' } }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        )) as unknown as typeof fetch,
    });
    try {
      const material = (await (
        await b.call('/api/mesh/relay/enroll/proof-material', {
          method: 'POST',
          body: JSON.stringify({ url: RELAY_URL }),
        })
      ).json()) as { relayHost: string; ts: number };
      const proof = signRelayEnrollProof(b.user.rootKey, {
        relayHost: material.relayHost,
        ts: material.ts,
      });
      const res = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          password: 'wrong',
          proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
        }),
      });
      expect(res.status).toBe(401);
      expect((await res.json()) as { code: string }).toMatchObject({
        code: 'RELAY_PASSWORD_INVALID',
      });
    } finally {
      b.close();
    }
  });

  test('meta-key/prepare admit 复用当前密钥换新世代，rotate 换新密钥', async () => {
    const b = await boot();
    try {
      const { metaKey } = await configureRelay(b);
      // 用一台**当前世代没封到**的成员：已封到的那台会走幂等应答（见下一条用例）。
      const fresh = await addUncoveredMember(b, 0x71);
      const admit = (await (
        await b.call('/api/mesh/relay/meta-key/prepare', {
          method: 'POST',
          body: JSON.stringify({ op: 'admit', node_id: fresh }),
        })
      ).json()) as { epoch: number; payload: string };
      expect(admit.epoch).toBe(2);
      const admitPayload = decodeMetaKeyPayload(decodeBase64url(admit.payload));
      expect(admitPayload.epoch).toBe(2);
      // 覆盖范围是全体未吊销成员：本机与新成员都要在里面。
      const admitEntries = admitPayload.entries.map(wrapEntryFromBytes);
      expect(admitEntries.map((entry) => entry.node_id).sort()).toEqual(
        [b.identity.nodeIdHex, fresh].sort()
      );
      const admitKey = await unwrapKeyForNode({
        entry: findWrapEntry(admitEntries, b.identity.nodeIdHex)!,
        nodeX25519Sk: b.identity.x25519PrivateKey,
      });
      expect(admitKey).toEqual(metaKey);

      const rotate = (await (
        await b.call('/api/mesh/relay/meta-key/prepare', {
          method: 'POST',
          body: JSON.stringify({ op: 'rotate' }),
        })
      ).json()) as { epoch: number; payload: string };
      const rotatePayload = decodeMetaKeyPayload(decodeBase64url(rotate.payload));
      const rotateKey = await unwrapKeyForNode({
        entry: findWrapEntry(rotatePayload.entries.map(wrapEntryFromBytes), b.identity.nodeIdHex)!,
        nodeX25519Sk: b.identity.x25519PrivateKey,
      });
      expect(rotateKey).not.toEqual(metaKey);

      const applied = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
        type: 'meta-key',
        payload: decodeBase64url(rotate.payload),
      });
      expect(applied.ok).toBe(true);
      const result = await b.secrets.reconcile();
      expect(result.metaEpoch).toBe(2);
      expect(await b.secrets.metaKey(2)).toEqual(rotateKey);
    } finally {
      b.close();
    }
  });

  test('meta-key/prepare admit 对已被当前世代封到的成员是幂等空操作，rotate 照旧换代', async () => {
    const b = await boot();
    try {
      await configureRelay(b);
      const fresh = await addUncoveredMember(b, 0x72);
      const ask = async (body: Record<string, unknown>) =>
        (await (
          await b.call('/api/mesh/relay/meta-key/prepare', {
            method: 'POST',
            body: JSON.stringify(body),
          })
        ).json()) as { epoch: number; payload: string; alreadyCovered?: boolean };

      // 第一次：真的要换代，并把记录落账（多入口并发补发的第一条）。
      const first = await ask({ op: 'admit', node_id: fresh });
      expect(first.alreadyCovered).toBeUndefined();
      expect(first.epoch).toBe(2);
      const applied = await b.service.signAndApply(b.user.userId, b.user.rootKey, {
        type: 'meta-key',
        payload: decodeBase64url(first.payload),
      });
      expect(applied.ok).toBe(true);
      await b.secrets.reconcile();

      // 第二次（另一个标签页 / 另一条入口）：不再换代，白换的世代会让全网重新封装一遍。
      const second = await ask({ op: 'admit', node_id: fresh });
      expect(second).toMatchObject({ alreadyCovered: true, epoch: 2, payload: '' });

      // 本机自己同样已被封到。
      expect(await ask({ op: 'admit', node_id: b.identity.nodeIdHex })).toMatchObject({
        alreadyCovered: true,
      });

      // rotate 不做幂等：吊销后换代的意义就是换出被吊销方解不开的新密钥。
      const rotate = await ask({ op: 'rotate' });
      expect(rotate.alreadyCovered).toBeUndefined();
      expect(rotate.epoch).toBe(3);
    } finally {
      b.close();
    }
  });

  test('meta-key/prepare 对未知节点报 404，未配置中继报 409', async () => {
    const b = await boot();
    try {
      const unconfigured = await b.call('/api/mesh/relay/meta-key/prepare', {
        method: 'POST',
        body: JSON.stringify({ op: 'rotate' }),
      });
      expect(unconfigured.status).toBe(409);
      expect((await unconfigured.json()) as { code: string }).toMatchObject({
        code: 'RELAY_NOT_CONFIGURED',
      });

      await configureRelay(b);
      const unknown = await b.call('/api/mesh/relay/meta-key/prepare', {
        method: 'POST',
        body: JSON.stringify({ op: 'admit', node_id: '00'.repeat(16) }),
      });
      expect(unknown.status).toBe(404);
    } finally {
      b.close();
    }
  });

  test('join-material 只在中继模式返回租户密钥', async () => {
    const b = await boot();
    try {
      expect((await b.call('/api/mesh/relay/join-material')).status).toBe(409);
      const { logKey } = await configureRelay(b);
      const body = (await (await b.call('/api/mesh/relay/join-material')).json()) as {
        logKey: string;
        relays: Array<{ url: string; tenantId: string; token: string }>;
        tenantId?: string;
        token?: string;
      };
      expect(body.tenantId).toBeUndefined();
      expect(body.token).toBeUndefined();
      expect(decodeBase64url(body.logKey)).toEqual(logKey);
      // 只带持有 enrollment 的那台中继，且带上它自己的租户凭据。
      expect(body.relays).toHaveLength(1);
      expect(body.relays[0].url).toBe(canonicalPublicUrl(RELAY_URL));
      expect(body.relays[0].tenantId).toBe(TENANT_ID);
      expect(decodeBase64url(body.relays[0].token)).toEqual(new Uint8Array(32).fill(6));
    } finally {
      b.close();
    }
  });

  test('enrollments fans out to every configured relay', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; token: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        token: headers.get(RELAY_TOKEN_HEADER.name),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const b = await boot({ fetchImpl });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const enrollment = await createEnrollment(b.user.rootKey, {
        uid: b.user.userId,
        rootEpoch: b.user.rootEpoch,
        now: Date.now(),
        ttlMs: 600_000,
      });
      const res = await b.call('/api/mesh/relay/enrollments', {
        method: 'POST',
        body: JSON.stringify({
          enroll_pk: encodeBase64url(enrollment.enrollPk),
          authorization: encodeBase64url(enrollment.authorizationBytes),
          authorization_sig: encodeBase64url(enrollment.authorizationSig),
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        ok: true;
        id: string;
        expiresAt: number;
        relays: Array<{
          url: string;
          tenantId: string;
          token?: string;
          accepted: boolean;
          error?: string;
        }>;
      };
      expect(body.ok).toBe(true);
      expect(body.relays).toHaveLength(2);
      expect(body.relays.every((row) => row.accepted && row.token)).toBe(true);
      expect(body.relays.map((row) => row.url)).toEqual([
        canonicalPublicUrl(RELAY_URL),
        canonicalPublicUrl(RELAY_URL_2),
      ]);
      expect(calls).toHaveLength(2);
      expect(calls.map((call) => call.url).sort()).toEqual(
        [
          `${canonicalPublicUrl(RELAY_URL)}/api/relay/tenants/${TENANT_ID}/enrollments`,
          `${canonicalPublicUrl(RELAY_URL_2)}/api/relay/tenants/${TENANT_ID}/enrollments`,
        ].sort()
      );
      expect(calls.every((call) => call.body.id === body.id)).toBe(true);
      expect(b.userStore.getEnrollmentTokenById(body.id)?.expiresAt).toBe(body.expiresAt);
    } finally {
      b.close();
    }
  });

  test('enrollments keeps the local token when one relay times out', async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('relay-2')) {
        return await new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
          if (init?.signal?.aborted) {
            abort();
            return;
          }
          init?.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const b = await boot({ fetchImpl, enrollmentFanoutTimeoutMs: 40 });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const enrollment = await createEnrollment(b.user.rootKey, {
        uid: b.user.userId,
        rootEpoch: b.user.rootEpoch,
        now: Date.now(),
        ttlMs: 600_000,
      });
      const res = await b.call('/api/mesh/relay/enrollments', {
        method: 'POST',
        body: JSON.stringify({
          enroll_pk: encodeBase64url(enrollment.enrollPk),
          authorization: encodeBase64url(enrollment.authorizationBytes),
          authorization_sig: encodeBase64url(enrollment.authorizationSig),
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        id: string;
        relays: Array<{ url: string; accepted: boolean; token?: string; error?: string }>;
      };
      const accepted = body.relays.find((row) => row.accepted);
      const timedOut = body.relays.find((row) => !row.accepted);
      expect(accepted?.url).toBe(canonicalPublicUrl(RELAY_URL));
      expect(accepted?.token).toBeTruthy();
      expect(timedOut?.url).toBe(canonicalPublicUrl(RELAY_URL_2));
      expect(timedOut?.error).toBe('timeout');
      expect(timedOut && 'token' in timedOut && timedOut.token).toBeFalsy();
      expect(b.userStore.getEnrollmentTokenById(body.id)?.expiresAt).toBeGreaterThan(Date.now());
    } finally {
      b.close();
    }
  });

  test('enrollments invalidates the local token when every relay rejects', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'ENROLLMENT_QUOTA' } }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const b = await boot({ fetchImpl });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const enrollment = await createEnrollment(b.user.rootKey, {
        uid: b.user.userId,
        rootEpoch: b.user.rootEpoch,
        now: Date.now(),
        ttlMs: 600_000,
      });
      const before = Date.now();
      const res = await b.call('/api/mesh/relay/enrollments', {
        method: 'POST',
        body: JSON.stringify({
          enroll_pk: encodeBase64url(enrollment.enrollPk),
          authorization: encodeBase64url(enrollment.authorizationBytes),
          authorization_sig: encodeBase64url(enrollment.authorizationSig),
        }),
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as {
        code: string;
        relays: Array<{ accepted: boolean; error?: string }>;
      };
      expect(body.code).toBe('RELAY_ENROLL_FANOUT_FAILED');
      expect(body.relays.every((row) => !row.accepted && row.error === 'ENROLLMENT_QUOTA')).toBe(
        true
      );
      const stored = b.userStore.getEnrollmentTokenByEnrollPublicKey(enrollment.enrollPk);
      expect(stored).not.toBeNull();
      expect(stored?.expiresAt).toBeLessThanOrEqual(before + 5_000);
    } finally {
      b.close();
    }
  });

  test('expired enrollment reports expired status without certificate and rejects late redeem', async () => {
    let clock = Date.now();
    const b = await boot({ now: () => clock });
    try {
      const enrollment = await createEnrollment(b.user.rootKey, {
        uid: b.user.userId,
        rootEpoch: b.user.rootEpoch,
        now: clock,
        ttlMs: 60_000,
      });
      const token = b.userStore.createEnrollmentToken({
        id: 'enr-exp-1',
        userId: b.user.userId,
        enrollPublicKey: enrollment.enrollPk,
        authorizationJson: JSON.stringify({
          authorization_b64: encodeBase64url(enrollment.authorizationBytes),
        }),
        authorizationSig: enrollment.authorizationSig,
        expiresAt: clock + 60_000,
      });
      const ed = generateEd25519KeyPair();
      const x = generateX25519KeyPair();
      const cert = createNodeCertificate(enrollment.enrollSk, {
        uid: b.user.userId,
        edPk: ed.publicKey,
        x25519Pk: x.publicKey,
        enrollPk: enrollment.enrollPk,
        now: clock,
      });

      const validRes = await b.call(`/api/mesh/relay/enrollments/${token.id}`);
      expect(validRes.status).toBe(200);
      expect(await validRes.json()).toMatchObject({ status: 'pending', alreadyAdmitted: false });

      clock += 60_000;
      const late = acceptRelayEnrollRedeemed(
        b.userStore,
        {
          t: 'enroll.redeemed',
          certificate: encodeBase64url(cert.certificateBytes),
          cert_sig: encodeBase64url(cert.certSig),
          enroll_pk: encodeBase64url(enrollment.enrollPk),
          node_id: bytesToHex(cert.nodeId),
        },
        clock
      );
      expect(late).toBeNull();
      expect(b.userStore.getEnrollmentTokenById(token.id)?.usedAt).toBeNull();

      const expiredRes = await b.call(`/api/mesh/relay/enrollments/${token.id}`);
      expect(expiredRes.status).toBe(200);
      const expiredBody = (await expiredRes.json()) as Record<string, unknown>;
      expect(expiredBody.status).toBe('expired');
      expect(expiredBody.alreadyAdmitted).toBe(false);
      expect(expiredBody.certificate).toBeUndefined();
      expect(expiredBody.cert_sig).toBeUndefined();
    } finally {
      b.close();
    }
  });

  test('an unrelated admission with the same node id cannot revive an expired enrollment', async () => {
    let clock = Date.now();
    const b = await boot({ now: () => clock });
    try {
      const enrollment = await createEnrollment(b.user.rootKey, {
        uid: b.user.userId,
        rootEpoch: b.user.rootEpoch,
        now: clock,
        ttlMs: 60_000,
      });
      const token = b.userStore.createEnrollmentToken({
        id: 'enr-admitted-1',
        userId: b.user.userId,
        enrollPublicKey: enrollment.enrollPk,
        authorizationJson: JSON.stringify({
          authorization_b64: encodeBase64url(enrollment.authorizationBytes),
          node_id: b.identity.nodeIdHex,
        }),
        authorizationSig: enrollment.authorizationSig,
        expiresAt: clock + 60_000,
      });
      b.userStore.markEnrollmentUsed(token.id, { nodeId: b.identity.nodeIdHex, now: clock });

      clock += 120_000;
      const res = await b.call(`/api/mesh/relay/enrollments/${token.id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        alreadyAdmitted: boolean;
        certificate?: string;
      };
      expect(body.status).toBe('expired');
      expect(body.alreadyAdmitted).toBe(false);
      expect(body.certificate).toBeUndefined();
      const existing = b.userStore.getCert(b.identity.nodeIdHex);
      if (!existing) throw new Error('expected local cert');
      b.userStore.upsertCert({
        ...existing,
        authorizationBytes: enrollment.authorizationBytes,
        authorizationSig: enrollment.authorizationSig,
      });
      const matched = await b.call(`/api/mesh/relay/enrollments/${token.id}`);
      expect(await matched.json()).toMatchObject({ status: 'redeemed', alreadyAdmitted: true });
    } finally {
      b.close();
    }
  });

  test('可信本机 GET /status 免密，公网与 peer 转发仍 401', async () => {
    const b = await boot();
    try {
      const local = new Request('http://localhost/api/mesh/relay/status');
      setMeshRequestContext(local, { via: MESH_VIA_SELF, clientIp: '127.0.0.1' });
      const localRes = await b.routes.handle(local, '/api/mesh/relay/status');
      expect(localRes?.status).toBe(200);

      const spoofed = new Request('http://localhost/api/mesh/relay/status', {
        headers: { 'x-tmex-client-source': 'local' },
      });
      setMeshRequestContext(spoofed, { via: MESH_VIA_SELF, clientIp: '203.0.113.10' });
      expect((await b.routes.handle(spoofed, '/api/mesh/relay/status'))?.status).toBe(401);

      const peer = new Request('http://localhost/api/mesh/relay/status', {
        headers: { 'x-tmex-client-source': 'local' },
      });
      setMeshRequestContext(peer, { via: 'ab'.repeat(16), clientIp: 'peer:entry' });
      expect((await b.routes.handle(peer, '/api/mesh/relay/status'))?.status).toBe(401);

      const leave = new Request('http://localhost/api/mesh/relay/leave/prepare', {
        method: 'POST',
      });
      setMeshRequestContext(leave, { via: MESH_VIA_SELF, clientIp: '127.0.0.1' });
      expect((await b.routes.handle(leave, '/api/mesh/relay/leave/prepare'))?.status).toBe(401);
    } finally {
      b.close();
    }
  });

  test('本机中继角色 enroll HTTP 改写到回环，proof 仍绑公网 host', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          tenant_id: TENANT_ID,
          token: encodeBase64url(new Uint8Array(32).fill(8)),
          password_epoch: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const b = await boot({
      fetchImpl,
      dial: { roles: { relay: true }, relayPublicUrl: RELAY_URL, gatewayPort: 19993 },
    });
    try {
      const material = (await (
        await b.call('/api/mesh/relay/enroll/proof-material', {
          method: 'POST',
          body: JSON.stringify({ url: RELAY_URL }),
        })
      ).json()) as { relayHost: string; ts: number };
      expect(material.relayHost).toBe(hostFromUrl(RELAY_URL));
      const proof = signRelayEnrollProof(b.user.rootKey, {
        relayHost: material.relayHost,
        ts: material.ts,
      });
      const res = await b.call('/api/mesh/relay/enroll', {
        method: 'POST',
        body: JSON.stringify({
          url: RELAY_URL,
          proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
        }),
      });
      expect(res.status).toBe(200);
      expect(calls).toEqual(['http://127.0.0.1:19993/api/relay/enroll']);
    } finally {
      b.close();
    }
  });
});

describe('POST /api/mesh/relay/switch', () => {
  test('切到已配置的另一条中继并记下首选', async () => {
    const url = canonicalPublicUrl(RELAY_URL);
    const url2 = canonicalPublicUrl(RELAY_URL_2);
    const switched: string[] = [];
    let live: { state: 'online' | 'offline' } | null = {
      state: 'online',
    };
    let attached = {
      publicUrl: url,
      since: 1,
    };
    const b = await boot({
      uplink: {
        attachedUplink: () => attached,
        liveClient: () => live as never,
        switchTo: async (target) => {
          switched.push(target);
          attached = { ...attached, publicUrl: target };
          live = { state: 'online' };
          return { ok: true as const };
        },
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(200);
      expect(switched).toEqual([url2]);
      expect(b.secrets.preferredRelayUrl()).toBe(url2);
      const body = (await res.json()) as { relays: Array<{ url: string }> };
      expect(body.relays.map((row) => row.url)).toEqual([url, url2]);
    } finally {
      b.close();
    }
  });

  test('未配置的地址回 404 RELAY_UNKNOWN', async () => {
    const b = await boot();
    try {
      await configureRelay(b);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'RELAY_UNKNOWN' });
    } finally {
      b.close();
    }
  });

  test('已被踢的中继回 409 RELAY_KICKED', async () => {
    const b = await boot();
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      b.secrets.store.markKicked(canonicalPublicUrl(RELAY_URL_2), true);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'RELAY_KICKED' });
    } finally {
      b.close();
    }
  });

  test('已经挂在目标上时回 409 RELAY_ALREADY_ATTACHED', async () => {
    const url = canonicalPublicUrl(RELAY_URL);
    const b = await boot({
      uplink: {
        attachedUplink: () => ({
          publicUrl: url,
          since: 1,
        }),
        liveClient: () => ({ state: 'online', lastConnectError: null }) as never,
      },
    });
    try {
      await configureRelay(b);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'RELAY_ALREADY_ATTACHED' });
    } finally {
      b.close();
    }
  });

  test('切换失败回 502 RELAY_SWITCH_FAILED 并带分类错误', async () => {
    const b = await boot({
      uplink: {
        switchTo: async () => ({ ok: false, reason: 'connect-timeout' }),
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({
        code: 'RELAY_SWITCH_FAILED',
        lastError: 'connect-timeout',
        lastErrorCode: 'connect-timeout',
      });
      expect(b.secrets.preferredRelayUrl()).toBeNull();
    } finally {
      b.close();
    }
  });

  test('超时未提交则 502 且不写入首选', async () => {
    const original = canonicalPublicUrl(RELAY_URL);
    const attached = {
      publicUrl: original,
      since: 1,
    };
    const live: { state: 'online' | 'offline' } | null = { state: 'online' };
    const b = await boot({
      switchTimeoutMs: 20,
      uplink: {
        attachedUplink: () => attached,
        liveClient: () => live as never,
        switchTo: async (_target, signal) => {
          await new Promise<void>((resolve) => {
            const done = () => resolve();
            if (signal?.aborted) {
              done();
              return;
            }
            signal?.addEventListener('abort', done, { once: true });
          });
          return { ok: false, reason: 'connect-timeout' };
        },
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({
        code: 'RELAY_SWITCH_FAILED',
        lastError: 'connect-timeout',
        lastErrorCode: 'connect-timeout',
      });
      expect(attached.publicUrl).toBe(original);
      expect(b.secrets.preferredRelayUrl()).toBeNull();
    } finally {
      b.close();
    }
  });

  test('提交成功后调用超时仍记首选', async () => {
    const url2 = canonicalPublicUrl(RELAY_URL_2);
    let attached = {
      publicUrl: canonicalPublicUrl(RELAY_URL),
      since: 1,
    };
    let live: { state: 'online' | 'offline' } | null = { state: 'online' };
    const b = await boot({
      switchTimeoutMs: 15,
      uplink: {
        attachedUplink: () => attached,
        liveClient: () => live as never,
        switchTo: async (target) => {
          attached = { ...attached, publicUrl: target };
          live = { state: 'online' };
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { ok: true as const };
        },
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const res = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(res.status).toBe(200);
      expect(attached.publicUrl).toBe(url2);
      expect(b.secrets.preferredRelayUrl()).toBe(url2);
    } finally {
      b.close();
    }
  });

  test('被并发切换取代的请求不得写成首选', async () => {
    const url = canonicalPublicUrl(RELAY_URL);
    const url2 = canonicalPublicUrl(RELAY_URL_2);
    const url3 = canonicalPublicUrl(RELAY_URL_3);
    let attachedUrl = url;
    let live: { state: 'online' | 'offline' } | null = { state: 'online' };
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted = false;
    const b = await boot({
      uplink: {
        attachedUplink: () => ({
          publicUrl: attachedUrl,
          since: 1,
        }),
        liveClient: () => live as never,
        switchTo: async (target) => {
          if (!firstStarted) {
            firstStarted = true;
            await firstGate;
            return { ok: false, reason: 'superseded' };
          }
          attachedUrl = target;
          live = { state: 'online' };
          return { ok: true as const };
        },
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2, RELAY_URL_3]);
      const first = b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      await waitUntil(() => firstStarted);
      const second = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_3 }),
      });
      expect(second.status).toBe(200);
      expect(b.secrets.preferredRelayUrl()).toBe(url3);
      releaseFirst();
      const firstRes = await first;
      expect(firstRes.status).toBe(502);
      expect(await firstRes.json()).toMatchObject({
        code: 'RELAY_SWITCH_FAILED',
        lastError: 'superseded',
      });
      expect(b.secrets.preferredRelayUrl()).toBe(url3);
      expect(attachedUrl).toBe(url3);
    } finally {
      b.close();
    }
  });
});

describe('POST /api/mesh/relay/unpin', () => {
  test('clears the pin and returns { ok: true, unpinned: true }', async () => {
    let attachedUrl = canonicalPublicUrl(RELAY_URL);
    const b = await boot({
      uplink: {
        attachedUplink: () => ({
          publicUrl: attachedUrl,
          since: 1,
        }),
        liveClient: () => ({ state: 'online', lastConnectError: null }) as never,
        switchTo: async (url) => {
          attachedUrl = url;
          return { ok: true as const };
        },
      },
    });
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      const switched = await b.call('/api/mesh/relay/switch', {
        method: 'POST',
        body: JSON.stringify({ url: RELAY_URL_2 }),
      });
      expect(switched.status).toBe(200);
      expect(b.secrets.preferredRelayUrl()).toBe(canonicalPublicUrl(RELAY_URL_2));
      const res = await b.call('/api/mesh/relay/unpin', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, unpinned: true });
      expect(b.secrets.preferredRelayUrl()).toBeNull();
    } finally {
      b.close();
    }
  });

  test('nothing pinned is still 200 { ok: true, unpinned: false }', async () => {
    const b = await boot();
    try {
      await configureRelays(b, [RELAY_URL, RELAY_URL_2]);
      expect(b.secrets.preferredRelayUrl()).toBeNull();
      const res = await b.call('/api/mesh/relay/unpin', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, unpinned: false });
    } finally {
      b.close();
    }
  });
});

describe('standalone 机器的中继接入', () => {
  test('本机登录门生效时 standalone 也能读 /api/mesh/relay/status（否则永远 401）', async () => {
    const b = await boot({ standalone: true });
    try {
      const res = await b.call('/api/mesh/relay/status');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { mode: string };
      // standalone 还没接中继：mode 为 none，但路由本身必须可达
      expect(body.mode).toBe('none');
    } finally {
      b.close();
    }
  });

  test('本机登录门未生效时仍然 401（没有用户就没有可签的根）', async () => {
    const b = await boot({ standalone: true, localAuthEffective: false });
    try {
      const res = await b.call('/api/mesh/relay/status');
      expect(res.status).toBe(401);
    } finally {
      b.close();
    }
  });
});
