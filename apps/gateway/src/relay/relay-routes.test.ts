import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  decodeAuthorization,
  decodeBase64url,
  encodeBase64url,
  hexToBytes,
  randomBytes,
  rootKeyFromSeed,
  signEd25519,
} from '@vibeterm/shared/auth';
import { sealRelayPack, signRelayEnrollProof } from '@vibeterm/shared/relay';
import { encodeRedeemPopMessage } from './redeem-pop';
import {
  RELAY_TEST_PUBLIC_URL,
  type RelayHarness,
  bootRelayHarness,
  enrollRelayRoot,
} from './relay-test-harness';

const RELAY_HOST = new URL(RELAY_TEST_PUBLIC_URL).host;

let harness: RelayHarness | null = null;

afterEach(async () => {
  await harness?.close();
  harness = null;
});

async function boot(opts?: Parameters<typeof bootRelayHarness>[0]): Promise<RelayHarness> {
  harness = await bootRelayHarness(opts);
  return harness;
}

function enrollBody(
  relay: RelayHarness,
  root: ReturnType<typeof rootKeyFromSeed>,
  extra?: Record<string, unknown>
): string {
  const proof = signRelayEnrollProof(root, { relayHost: RELAY_HOST, ts: relay.now() });
  return JSON.stringify({
    root_public_key: encodeBase64url(root.publicKey),
    root_epoch: 0,
    proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
    ...extra,
  });
}

function errorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

function redeemEnrollmentBody(node: {
  enroll: { publicKey: Uint8Array };
  nodeId: string;
  ed: { secretKey: Uint8Array };
  certBytes: Uint8Array;
  certSig: Uint8Array;
}): string {
  const pop = signEd25519(
    node.ed.secretKey,
    encodeRedeemPopMessage({
      enrollmentId: encodeBase64url(node.enroll.publicKey),
      nodeId: hexToBytes(node.nodeId),
      certBytes: node.certBytes,
    })
  );
  return JSON.stringify({
    certificate: encodeBase64url(node.certBytes),
    cert_sig: encodeBase64url(node.certSig),
    pop: encodeBase64url(pop),
  });
}

describe('relay health', () => {
  test('is unauthenticated and reports counts', async () => {
    const relay = await boot();
    const res = await relay.fetch('/api/relay/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.version).toBe('1.1.23');
    expect(body.tenants).toBe(0);
    expect(body.nodesOnline).toBe(0);
    expect(typeof body.uptimeMs).toBe('number');
  });

  test('rejects non-GET with 405', async () => {
    const relay = await boot();
    const res = await relay.fetch('/api/relay/health', { method: 'POST' });
    expect(res.status).toBe(405);
  });

  test('unknown /api/relay routes are 404', async () => {
    const relay = await boot();
    const res = await relay.fetch('/api/relay/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: 'RELAY_NOT_FOUND', message: 'RELAY_NOT_FOUND' },
    });
  });
});

describe('relay enroll', () => {
  test('issues a tenant id and token without a password', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    expect(tenant.id).toMatch(/^[0-9a-f]{32}$/);
    expect(tenant.token.length).toBeGreaterThan(20);
    expect(tenant.passwordEpoch).toBe(0);
    const raw = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, rootKeyFromSeed(randomBytes(32))),
    });
    expect(((await raw.json()) as { passwordVerified: boolean }).passwordVerified).toBe(false);
  });

  test('re-enrolling the same root key keeps the tenant id and rotates the token', async () => {
    const relay = await boot();
    const root = rootKeyFromSeed(randomBytes(32));
    const first = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, root),
    });
    const second = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, root),
    });
    const a = (await first.json()) as { tenant_id: string; token: string };
    const b = (await second.json()) as { tenant_id: string; token: string };
    expect(b.tenant_id).toBe(a.tenant_id);
    expect(b.token).not.toBe(a.token);
  });

  test('a full relay rejects a new tenant with 409 but still re-issues tokens', async () => {
    const relay = await boot();
    const first = await relay.createTenant();
    relay.runtime.configStore.setLimits(
      { maxTenants: 1, totalBandwidthBytesPerSec: null, fairShare: true },
      relay.now()
    );
    const newcomer = rootKeyFromSeed(randomBytes(32));
    const rejected = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, newcomer),
    });
    expect(rejected.status).toBe(409);
    expect(((await rejected.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_QUOTA_TENANTS'
    );
    expect(relay.runtime.tenants.count()).toBe(1);
    // 已在册的租户重新 enroll（换令牌）不受满员影响，否则被踢后就再也回不来。
    const reissued = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, first.root),
    });
    expect(reissued.status).toBe(200);
    expect(((await reissued.json()) as { tenant_id: string }).tenant_id).toBe(first.id);
  });

  test('a tenant cap lowered during the password check is honoured', async () => {
    const relay = await boot();
    await relay.createTenant();
    const store = relay.runtime.configStore;
    const real = store.ensure.bind(store);
    const seen: Array<number | null> = [];
    const spy = spyOn(store, 'ensure').mockImplementation((now: number) => {
      const record = real(now);
      seen.push(record.limits.maxTenants);
      // 第一次读之后立刻改上限：等价于运营者趁 checkEnrollPassword 那一段 await 调小了上限。
      if (seen.length === 1) {
        store.setLimits({ maxTenants: 1, totalBandwidthBytesPerSec: null, fairShare: true }, now);
      }
      return record;
    });
    const newcomer = rootKeyFromSeed(randomBytes(32));
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, newcomer),
    });
    spy.mockRestore();
    // 口令校验之前读到的还是「不限」：409 只能来自校验之后的重读。
    expect(seen[0]).toBeNull();
    expect(seen.length).toBeGreaterThan(1);
    expect(res.status).toBe(409);
    expect(relay.runtime.tenants.count()).toBe(1);
  });

  test('rejects a proof signed for another relay host', async () => {
    const relay = await boot();
    const root = rootKeyFromSeed(randomBytes(32));
    const proof = signRelayEnrollProof(root, { relayHost: 'evil.example', ts: relay.now() });
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        root_public_key: encodeBase64url(root.publicKey),
        root_epoch: 0,
        proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
      }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('RELAY_BAD_PROOF');
  });

  test('rejects a stale proof', async () => {
    const relay = await boot();
    const root = rootKeyFromSeed(randomBytes(32));
    const body = enrollBody(relay, root);
    relay.advance(10 * 60 * 1000);
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(401);
  });

  test('requires and checks the relay password, and rate-limits failures', async () => {
    const relay = await boot({ password: 'let-me-in' });
    const root = rootKeyFromSeed(randomBytes(32));
    const missing = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, root),
    });
    expect(missing.status).toBe(401);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_PASSWORD_REQUIRED'
    );
    for (let i = 0; i < 5; i++) {
      const wrong = await relay.fetch('/api/relay/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: enrollBody(relay, root, { password: 'nope' }),
      });
      expect(wrong.status).toBe(401);
    }
    const limited = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, root, { password: 'let-me-in' }),
    });
    expect(limited.status).toBe(429);
  });

  test('accepts the correct password', async () => {
    const relay = await boot({ password: 'let-me-in' });
    const root = rootKeyFromSeed(randomBytes(32));
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: enrollBody(relay, root, { password: 'let-me-in' }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { passwordVerified: boolean }).passwordVerified).toBe(true);
  });

  test('rejects malformed bodies', async () => {
    const relay = await boot();
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root_public_key: 'zz', root_epoch: 0 }),
    });
    expect(res.status).toBe(400);
  });
});

describe('relay redeem', () => {
  test('rejects a missing or wrong tenant token', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const node = tenant.addNode();
    const noToken = await relay.fetch(`/api/relay/tenants/${tenant.id}/enrollments/redeem`, {
      method: 'POST',
      body: '{}',
    });
    expect(noToken.status).toBe(401);
    const wrongToken = await relay.tenantFetch(
      `/api/relay/tenants/${tenant.id}/enrollments/redeem`,
      'not-the-token',
      { method: 'POST', body: JSON.stringify({ certificate: encodeBase64url(node.certBytes) }) }
    );
    expect(wrongToken.status).toBe(401);
  });

  test('redeems an enrollment created over the uplink and returns the key log', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    const second = tenant.addNode();
    await tenant.createEnrollment(second, client);
    const res = await tenant.redeem(second);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tenant_id: string;
      relays: string[];
      key_log: unknown[];
      rtc: { stun: string[] };
    };
    expect(body.tenant_id).toBe(tenant.id);
    expect(body.relays).toEqual([RELAY_TEST_PUBLIC_URL]);
    expect(body.rtc.stun).toEqual(['stun:stun.example:3478']);
    expect(body.key_log).toEqual([]);
    const pushed = await client.inbox.takeOf('enroll.redeemed');
    expect(pushed.t === 'enroll.redeemed' && pushed.node_id).toBe(second.nodeId);
  });

  test('HTTP redeem notifies quota for the tenant', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    const second = tenant.addNode();
    await tenant.createEnrollment(second, client);
    const notifyQuota = spyOn(relay.runtime.uplink, 'notifyQuota');
    const res = await tenant.redeem(second);
    expect(res.status).toBe(200);
    expect(notifyQuota).toHaveBeenCalledTimes(1);
    expect(notifyQuota).toHaveBeenCalledWith(tenant.id);
    notifyQuota.mockRestore();
  });

  test('exposes the stored authorization by enroll_pk so the joining node learns the uid', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    const second = tenant.addNode();
    await tenant.createEnrollment(second, client);
    const res = await tenant.lookupEnrollment(second);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      authorization: string;
      authorization_sig: string;
      exp: number;
      used_at: number | null;
    };
    expect(decodeAuthorization(decodeBase64url(body.authorization)).uid).toBe(tenant.uid);
    expect(decodeBase64url(body.authorization_sig)).toHaveLength(64);
    expect(typeof body.exp).toBe('number');
    expect(body.used_at).toBeNull();
    expect((await tenant.redeem(second)).status).toBe(200);
    const after = (await (await tenant.lookupEnrollment(second)).json()) as {
      used_at: number | null;
    };
    expect(typeof after.used_at).toBe('number');
  });

  test('enrollment lookup needs the tenant token and 404s for unknown keys', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const node = tenant.addNode();
    expect((await tenant.lookupEnrollment(node, 'wrong-token')).status).toBe(401);
    const missing = await tenant.lookupEnrollment(node);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_NOT_FOUND'
    );
  });

  test('force_rotate: old join token is stale, garbage is invalid, current still works', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    const joiner = tenant.addNode();
    await tenant.createEnrollment(joiner, client);
    const rotated = await enrollRelayRoot(relay, tenant.root, { forceRotate: true });
    const current = rotated.token;
    if (!current) throw new Error('expected a rotated tenant token');

    const staleLookup = await tenant.lookupEnrollment(joiner, tenant.token);
    expect(staleLookup.status).toBe(401);
    expect(await staleLookup.json()).toEqual({
      error: { code: 'RELAY_JOIN_CODE_STALE', message: 'RELAY_JOIN_CODE_STALE' },
    });
    const staleRedeem = await tenant.redeem(joiner);
    expect(staleRedeem.status).toBe(401);
    expect(errorCode(await staleRedeem.json())).toBe('RELAY_JOIN_CODE_STALE');

    const garbageLookup = await tenant.lookupEnrollment(joiner, 'not-the-token');
    expect(garbageLookup.status).toBe(401);
    expect(errorCode(await garbageLookup.json())).toBe('RELAY_TOKEN_INVALID');
    const garbageRedeem = await relay.tenantFetch(
      `/api/relay/tenants/${tenant.id}/enrollments/redeem`,
      'not-the-token',
      { method: 'POST', body: redeemEnrollmentBody(joiner) }
    );
    expect(garbageRedeem.status).toBe(401);
    expect(errorCode(await garbageRedeem.json())).toBe('RELAY_TOKEN_INVALID');

    const okLookup = await tenant.lookupEnrollment(joiner, current);
    expect(okLookup.status).toBe(200);
    const okRedeem = await relay.tenantFetch(
      `/api/relay/tenants/${tenant.id}/enrollments/redeem`,
      current,
      { method: 'POST', body: redeemEnrollmentBody(joiner) }
    );
    expect(okRedeem.status).toBe(200);
  });

  test('another tenant cannot read an enrollment it does not own', async () => {
    const relay = await boot();
    const a = await relay.createTenant();
    const b = await relay.createTenant();
    const owner = a.addNode();
    const client = await a.connect(owner);
    await client.inbox.takeOf('auth.ok');
    const pending = a.addNode();
    await a.createEnrollment(pending, client);
    const res = await relay.tenantFetch(
      `/api/relay/tenants/${b.id}/enrollments/${encodeURIComponent(
        encodeBase64url(pending.enroll.publicKey)
      )}`,
      b.token
    );
    expect(res.status).toBe(404);
  });

  test('refuses to redeem the same enrollment twice', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    const second = tenant.addNode();
    await tenant.createEnrollment(second, client);
    expect((await tenant.redeem(second)).status).toBe(200);
    const again = await tenant.redeem(second);
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_ENROLLMENT_USED'
    );
  });

  test('rejects an expired enrollment at lookup, redeem, and store consume before sweep', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    const second = tenant.addNode();
    await tenant.createEnrollment(second, client);

    const before = await tenant.lookupEnrollment(second);
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as { exp: number; now: number };
    expect(beforeBody.now).toBe(relay.now());
    expect(beforeBody.exp).toBeGreaterThan(beforeBody.now);

    relay.advance(beforeBody.exp - beforeBody.now);
    const expiredLookup = await tenant.lookupEnrollment(second);
    expect(expiredLookup.status).toBe(400);
    expect(errorCode(await expiredLookup.json())).toBe('RELAY_ENROLLMENT_EXPIRED');

    const expiredRedeem = await tenant.redeem(second);
    expect(expiredRedeem.status).toBe(400);
    expect(errorCode(await expiredRedeem.json())).toBe('RELAY_ENROLLMENT_EXPIRED');
    expect(relay.runtime.tenants.getNode(tenant.id, second.nodeId)).toBeNull();

    const stored = relay.runtime.tenants.getEnrollmentByEnrollPk(second.enroll.publicKey);
    expect(stored).not.toBeNull();
    expect(
      relay.runtime.tenants.consumeEnrollment(stored?.id ?? '', second.nodeId, relay.now())
    ).toBe(false);
  });

  test('enforces the node-count quota at redeem', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const first = tenant.addNode();
    const client = await tenant.connect(first);
    await client.inbox.takeOf('auth.ok');
    await relay.adminFetch(`/api/relay/tenants/${tenant.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        quota: { maxNodes: 1, maxStreams: 4, bandwidthBytesPerSec: null },
      }),
    });
    const second = tenant.addNode();
    await tenant.createEnrollment(second, client);
    const res = await tenant.redeem(second);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_QUOTA_NODES'
    );
  });

  test('rejects an unknown enrollment', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const node = tenant.addNode();
    const res = await tenant.redeem(node);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_ENROLLMENT_UNKNOWN'
    );
  });

  test('never leaks another tenant enrollment', async () => {
    const relay = await boot();
    const a = await relay.createTenant();
    const b = await relay.createTenant();
    const nodeA = a.addNode();
    const clientA = await a.connect(nodeA);
    await clientA.inbox.takeOf('auth.ok');
    const pending = a.addNode();
    await a.createEnrollment(pending, clientA);
    const res = await relay.tenantFetch(`/api/relay/tenants/${b.id}/enrollments/redeem`, b.token, {
      method: 'POST',
      body: JSON.stringify({
        certificate: encodeBase64url(pending.certBytes),
        cert_sig: encodeBase64url(pending.certSig),
        pop: encodeBase64url(new Uint8Array(64)),
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_ENROLLMENT_UNKNOWN'
    );
  });
});

describe('relay password pack', () => {
  async function uploadPack(
    relay: RelayHarness,
    tenant: Awaited<ReturnType<RelayHarness['createTenant']>>,
    opts?: { rootEpoch?: number; headSeq?: number; seed?: Uint8Array }
  ) {
    const kdf = {
      salt: encodeBase64url(randomBytes(16)),
      memory_kib: 8,
      iterations: 1,
      parallelism: 1,
    };
    const sealed = await sealRelayPack({
      rootSeed: opts?.seed ?? tenant.root.seed,
      tenantId: tenant.id,
      rootPublicKey: tenant.root.publicKey,
      rootEpoch: opts?.rootEpoch ?? tenant.rootEpoch(),
      plaintext: {
        log_key: randomBytes(32),
        token: randomBytes(32),
        head_seq: BigInt(opts?.headSeq ?? 0),
        head_hash: randomBytes(32),
        issued_at: BigInt(relay.now()),
      },
    });
    return relay.tenantFetch(`/api/relay/tenants/${tenant.id}/pack`, tenant.token, {
      method: 'POST',
      body: JSON.stringify({
        sealed_pack: encodeBase64url(sealed),
        kdf_params: kdf,
        root_epoch: opts?.rootEpoch ?? tenant.rootEpoch(),
        head_seq: opts?.headSeq ?? 0,
      }),
    });
  }

  test('GET kdf is unauthenticated, 404 for unknown tenant, omits pack', async () => {
    const relay = await boot();
    const missing = await relay.fetch('/api/relay/tenants/ffffffffffffffffffffffffffffffff/kdf');
    expect(missing.status).toBe(404);
    const tenant = await relay.createTenant();
    const empty = await relay.fetch(`/api/relay/tenants/${tenant.id}/kdf`);
    expect(empty.status).toBe(404);
    const uploaded = await uploadPack(relay, tenant);
    expect(uploaded.status).toBe(200);
    const kdf = await relay.fetch(`/api/relay/tenants/${tenant.id}/kdf`);
    expect(kdf.status).toBe(200);
    const body = (await kdf.json()) as Record<string, unknown>;
    expect(body.kdf_params).toBeTruthy();
    expect(body.sealed_pack).toBeUndefined();
    expect(typeof body.root_epoch).toBe('number');
    const status = await relay.adminFetch('/api/relay/status');
    const payload = (await status.json()) as { tenants: Array<Record<string, unknown>> };
    expect(payload.tenants[0]?.sealed_pack).toBeUndefined();
    expect(payload.tenants[0]?.kdf_params).toBeUndefined();
    expect(payload.tenants[0]?.kdf_params_json).toBeUndefined();
  });

  test('enroll mode join returns pack and does not rotate the token', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    await uploadPack(relay, tenant);
    const tokenBefore = tenant.token;
    const hashBefore = relay.runtime.tenants.get(tenant.id)?.tokenHash;
    const proof = signRelayEnrollProof(tenant.root, { relayHost: RELAY_HOST, ts: relay.now() });
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'join',
        tenant_id: tenant.id,
        root_public_key: encodeBase64url(tenant.root.publicKey),
        root_epoch: tenant.rootEpoch(),
        proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tenant_id: string;
      sealed_pack: string;
      token?: string;
    };
    expect(body.tenant_id).toBe(tenant.id);
    expect(typeof body.sealed_pack).toBe('string');
    expect(body.token).toBeUndefined();
    expect(relay.runtime.tenants.get(tenant.id)?.tokenHash).toBeDefined();
    const rejoinProof = signRelayEnrollProof(tenant.root, {
      relayHost: RELAY_HOST,
      ts: relay.now(),
    });
    const again = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'join',
        tenant_id: tenant.id,
        root_public_key: encodeBase64url(tenant.root.publicKey),
        root_epoch: tenant.rootEpoch(),
        proof: { bytes: encodeBase64url(rejoinProof.bytes), sig: encodeBase64url(rejoinProof.sig) },
      }),
    });
    expect(again.status).toBe(200);
    expect(tokenBefore).toBe(tenant.token);
    expect(relay.runtime.tenants.get(tenant.id)?.tokenHash).toBe(hashBefore);
  });

  test('join with the wrong root proof is 401 and leaves the token alone', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    await uploadPack(relay, tenant);
    const hashBefore = relay.runtime.tenants.get(tenant.id)?.tokenHash;
    const stranger = rootKeyFromSeed(randomBytes(32));
    const proof = signRelayEnrollProof(stranger, { relayHost: RELAY_HOST, ts: relay.now() });
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'join',
        tenant_id: tenant.id,
        root_public_key: encodeBase64url(stranger.publicKey),
        root_epoch: tenant.rootEpoch(),
        proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
      }),
    });
    expect(res.status).toBe(401);
    expect(relay.runtime.tenants.get(tenant.id)?.tokenHash).toBe(hashBefore);
  });

  test('join on a kicked tenant is 401 without reissue', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    await uploadPack(relay, tenant);
    relay.runtime.tenants.setKicked(tenant.id, true);
    const proof = signRelayEnrollProof(tenant.root, { relayHost: RELAY_HOST, ts: relay.now() });
    const res = await relay.fetch('/api/relay/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'join',
        tenant_id: tenant.id,
        root_public_key: encodeBase64url(tenant.root.publicKey),
        root_epoch: tenant.rootEpoch(),
        proof: { bytes: encodeBase64url(proof.bytes), sig: encodeBase64url(proof.sig) },
      }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_TENANT_KICKED'
    );
  });

  test('宽限令牌不能覆盖当前密封包，但仍可读取日志', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const rotated = await enrollRelayRoot(relay, tenant.root);
    if (!rotated.token) throw new Error('missing current token');
    expect((await uploadPack(relay, { ...tenant, token: rotated.token })).status).toBe(200);
    const currentPack = relay.runtime.tenants.get(tenant.id)?.sealedPack;
    const stale = await uploadPack(relay, tenant);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_TOKEN_NOT_CURRENT'
    );
    expect(relay.runtime.tenants.get(tenant.id)?.sealedPack).toEqual(currentPack);
    expect(
      (await relay.tenantFetch(`/api/relay/tenants/${tenant.id}/keylog`, tenant.token)).status
    ).toBe(200);
  });

  test('pack upload rejects a head the relay does not have and a stale root_epoch', async () => {
    const relay = await boot();
    const tenant = await relay.createTenant();
    const ahead = await uploadPack(relay, tenant, { headSeq: 9 });
    expect(ahead.status).toBe(409);
    expect(((await ahead.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_PACK_HEAD_AHEAD'
    );
    const ok = await uploadPack(relay, tenant);
    expect(ok.status).toBe(200);
    const stale = await uploadPack(relay, tenant, { rootEpoch: tenant.rootEpoch() + 1 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe(
      'RELAY_PACK_EPOCH_MISMATCH'
    );
  });
});
