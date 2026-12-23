import { afterEach, describe, expect, test } from 'bun:test';
import {
  getMeshNodesState,
  resetMeshNodesStateForTest,
  setMeshNodesStateForTest,
} from '@/node/mesh-nodes';
import { ApiClient, SELF_NODE_ID, clearResponseHooks } from '@vibeterm/api-client';
import {
  AuthApi,
  type AuthenticationResponseJSON,
  type MeshNode,
  WebAuthnError,
  configureSessionInterceptor,
  installSessionInterceptor,
  onAuthRequired,
  uninstallSessionInterceptor,
} from '@vibeterm/api-client/auth/index';
import {
  decodeBase64url,
  decodeDelegation,
  decodeLogin,
  decodePasskeyAssertion,
  encodeBase64url,
  rootKeyFromSeed,
  verifyDelegation,
  verifyLogin,
} from '@vibeterm/shared/auth';
import {
  LOGIN_RETRY_FIRST_MS,
  getNodeLoginFailure,
  setNodeLoginRetryTimersForTest,
} from './node-login-retry';
import {
  NODE_LOGIN_FANOUT,
  clearSessionKey,
  ensureNodeLogin,
  getSessionKey,
  hasSessionKey,
  isSessionReplacementPending,
  readSessionSecrets,
  replaceSessionKey,
  resetNodeLoginsForTest,
  setLoginLoaderForTest,
  whenSessionReplacementSettled,
} from './session-key-store';
import {
  establishSessionFromPasskey,
  establishSessionFromSeed,
  loginSelf,
  loginToNode,
  resumeSessionAfterPasswordChange,
  selectPasskeyCredential,
  setPasskeyCeremonyForTest,
} from './session-login';

const UID = 'alice';
/** node id 一律是规范的 32 位小写 hex（`assertNodeId` 只接受这种形态）。 */
const ENTRY = '0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e';
const NODE_A = '0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a';
const NODE_B = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const NODE_UNKNOWN = '0909090909090909090909090909090c';

function fill(length: number, value: number): Uint8Array {
  const out = new Uint8Array(length);
  out.fill(value);
  return out;
}

const ROOT_SEED = fill(32, 0x11);
const ROOT_PUBLIC_KEY = rootKeyFromSeed(ROOT_SEED).publicKey;
const ENTRY_PK = fill(32, 0x55);
const NODE_A_PK = fill(32, 0x22);
const NODE_B_PK = fill(32, 0x33);
const NONCE = fill(32, 0x44);

interface Captured {
  login?: Record<string, unknown>;
  loginCalls: { nodeId: string; body: Record<string, unknown> }[];
  challengeCalls: string[];
  meshListCalls: number;
}

function mockApi(options: {
  nodes?: { id: string; publicKey: Uint8Array; online?: boolean; loggedIn?: boolean }[];
  nodePkOverride?: Record<string, Uint8Array>;
  loginStatus?: (nodeId: string) => number;
  /** 非 200 时返回的业务码（缺省 BAD_SIGNATURE）。 */
  loginErrorCode?: string;
  /** `/api/mesh/nodes` 失败（entry 已登录但列表拉不到）。 */
  meshListStatus?: number;
  /** `POST /api/auth/challenge` 的非 200 状态与业务码。 */
  challengeStatus?: number;
  challengeCode?: string;
  /** entry 自身在 mesh 列表里的公钥（默认与 challenge 返回的一致）。 */
  entryPkInList?: Uint8Array;
  /** 让匹配的请求直接网络失败。 */
  offline?: (url: string) => boolean;
}): { api: AuthApi; captured: Captured } {
  const nodes = options.nodes ?? [{ id: NODE_A, publicKey: NODE_A_PK }];
  const captured: Captured = { loginCalls: [], challengeCalls: [], meshListCalls: 0 };

  const client = new ApiClient('', (url, init) => {
    if (options.offline?.(url)) return Promise.reject(new Error('offline'));
    if (url === '/api/mesh/nodes') {
      captured.meshListCalls += 1;
      if (options.meshListStatus && options.meshListStatus !== 200) {
        return Promise.resolve(new Response('nope', { status: options.meshListStatus }));
      }
      const rows = [
        {
          id: ENTRY,
          name: 'entry',
          publicKey: encodeBase64url(options.entryPkInList ?? ENTRY_PK),
          online: true,
          reach: 'direct',
          version: '0.0.0',
          direct_capable: true,
          loggedIn: true,
        },
        ...nodes.map((node) => ({
          id: node.id,
          name: node.id,
          publicKey: encodeBase64url(node.publicKey),
          online: node.online ?? true,
          reach: 'direct',
          version: '0.0.0',
          direct_capable: true,
          loggedIn: node.loggedIn ?? false,
        })),
      ];
      return Promise.resolve(Response.json({ nodes: rows }));
    }
    // self 路径没有 `/n/<id>` 前缀。
    const selfMatch = /^\/api\/auth\/(challenge|login)$/.exec(url);
    const match = selfMatch ?? /^\/n\/([^/]+)\/api\/auth\/(challenge|login)$/.exec(url);
    if (!match) return Promise.resolve(new Response('not found', { status: 404 }));
    const nodeId = selfMatch ? 'self' : decodeURIComponent(match[1]);
    const kind = selfMatch ? match[1] : match[2];
    if (kind === 'challenge') {
      captured.challengeCalls.push(nodeId);
      if (options.challengeStatus && options.challengeStatus !== 200) {
        return Promise.resolve(
          options.challengeCode
            ? Response.json({ code: options.challengeCode }, { status: options.challengeStatus })
            : new Response('<html>bad gateway</html>', { status: options.challengeStatus })
        );
      }
      const pk =
        options.nodePkOverride?.[nodeId] ??
        (selfMatch ? ENTRY_PK : nodes.find((node) => node.id === nodeId)?.publicKey) ??
        NODE_A_PK;
      return Promise.resolve(
        Response.json({
          challenge_id: `c-${nodeId}`,
          nonce: encodeBase64url(NONCE),
          nodePk: encodeBase64url(pk),
        })
      );
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    captured.loginCalls.push({ nodeId, body });
    captured.login = body;
    const status = options.loginStatus?.(nodeId) ?? 200;
    if (status !== 200) {
      return Promise.resolve(
        Response.json({ code: options.loginErrorCode ?? 'BAD_SIGNATURE' }, { status })
      );
    }
    // B2-2b 契约：登录成功体只有 expires_at，没有 sid。
    return Promise.resolve(Response.json({ expires_at: 1 }));
  });

  return { api: new AuthApi(client), captured };
}

function meshRow(id: string, publicKey: Uint8Array): MeshNode {
  return {
    id,
    name: id,
    publicKey: encodeBase64url(publicKey),
    online: true,
    reach: 'lan',
    version: null,
    direct_capable: false,
    inventory: null,
    loggedIn: false,
  };
}

function establishRoot(opts: { hasTotp?: boolean; totpCode?: string } = {}) {
  return establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
    uid: UID,
    entryNodeId: ENTRY,
    rootEpoch: 0,
    hasTotp: opts.hasTotp ?? false,
    totpCode: opts.totpCode,
  });
}

afterEach(() => {
  clearSessionKey();
  resetNodeLoginsForTest();
  resetMeshNodesStateForTest();
  setLoginLoaderForTest();
  // 登录记账收在 `ensureNodeLogin` 里，本文件的失败用例会往里写记录并排真实定时器：
  // 传 null 把在途定时器掐掉、记账清空，同时还原真实定时器实现，不留给下一个测试文件。
  setNodeLoginRetryTimersForTest(null);
});

describe('establishSessionFromSeed', () => {
  test('派生 delegation 并清零传入的 seed', async () => {
    const seed = new Uint8Array(ROOT_SEED);
    const info = await establishSessionFromSeed(seed, {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 0,
      hasTotp: false,
    });
    expect(seed.every((byte) => byte === 0)).toBe(true);
    expect(info.method).toBe('root');
    expect(info.uid).toBe(UID);
    expect(info.expiresAt - info.issuedAt).toBe(18 * 60 * 60 * 1000);
    expect(hasSessionKey()).toBe(true);
  });

  test('clearSessionKey 之后读不到会话钥', async () => {
    await establishRoot();
    clearSessionKey();
    expect(getSessionKey()).toBeNull();
  });

  test('会话钥生成失败：seed 照样清零，不留下任何会话', async () => {
    const seed = new Uint8Array(ROOT_SEED);
    await expect(
      establishSessionFromSeed(seed, {
        uid: UID,
        entryNodeId: ENTRY,
        rootEpoch: 0,
        hasTotp: false,
        generateSessionKeyPair: () => {
          throw new Error('no ed25519 here');
        },
      })
    ).rejects.toThrow('no ed25519 here');
    expect(seed.every((byte) => byte === 0)).toBe(true);
    expect(getSessionKey()).toBeNull();
  });

  test('createDelegation 抛（sess_pk 长度不对）：seed 与 sk_sess 都清零', async () => {
    const seed = new Uint8Array(ROOT_SEED);
    const secretKey = fill(32, 0x31);
    await expect(
      establishSessionFromSeed(seed, {
        uid: UID,
        entryNodeId: ENTRY,
        rootEpoch: 0,
        hasTotp: false,
        generateSessionKeyPair: () => ({ publicKey: fill(8, 0x32), secretKey }),
      })
    ).rejects.toThrow('sessPk must be 32 bytes');
    expect(seed.every((byte) => byte === 0)).toBe(true);
    expect(secretKey.every((byte) => byte === 0)).toBe(true);
    expect(getSessionKey()).toBeNull();
  });

  test('k_totp 的 HKDF 抛：seed 与 sk_sess 清零，手上那份旧会话不受影响', async () => {
    await establishRoot();
    const oldIssuedAt = getSessionKey()?.issuedAt as number;
    const seed = new Uint8Array(ROOT_SEED);
    const secretKey = fill(32, 0x41);

    await expect(
      establishSessionFromSeed(seed, {
        uid: UID,
        entryNodeId: ENTRY,
        rootEpoch: 0,
        hasTotp: true,
        generateSessionKeyPair: () => ({ publicKey: fill(32, 0x42), secretKey }),
        deriveKTotp: () => {
          throw new Error('hkdf failed');
        },
      })
    ).rejects.toThrow('hkdf failed');
    expect(seed.every((byte) => byte === 0)).toBe(true);
    expect(secretKey.every((byte) => byte === 0)).toBe(true);
    expect(getSessionKey()?.issuedAt).toBe(oldIssuedAt);
  });
});

describe('replaceSessionKey（两阶段会话替换）', () => {
  test('新会话被接受：旧会话材料清零，内存里留下新的那一份', async () => {
    await establishRoot();
    const previous = readSessionSecrets();
    const oldSig = previous?.delegationSig as Uint8Array;
    const oldIssuedAt = previous?.info.issuedAt as number;

    const info = await replaceSessionKey(
      async () => {
        await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
          uid: UID,
          entryNodeId: ENTRY,
          rootEpoch: 1,
          hasTotp: false,
          now: oldIssuedAt + 1000,
        });
        return { ok: true } as const;
      },
      (result) => result.ok
    );

    expect(info.ok).toBe(true);
    expect(oldSig.every((byte) => byte === 0)).toBe(true);
    expect(getSessionKey()?.issuedAt).toBe(oldIssuedAt + 1000);
  });

  test('新会话被拒：旧会话原样装回，新的那一份被清零', async () => {
    await establishRoot();
    const previous = readSessionSecrets();
    const oldSig = previous?.delegationSig as Uint8Array;
    const oldIssuedAt = previous?.info.issuedAt as number;
    let newSig: Uint8Array | null = null;

    const outcome = await replaceSessionKey(
      async () => {
        await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
          uid: UID,
          entryNodeId: ENTRY,
          rootEpoch: 1,
          hasTotp: false,
          now: oldIssuedAt + 1000,
        });
        newSig = readSessionSecrets()?.delegationSig ?? null;
        return { ok: false, code: 'NETWORK_ERROR' } as const;
      },
      (result) => result.ok
    );

    expect(outcome.ok).toBe(false);
    // 服务端没有撤销旧会话，页面不该因为一次新登录没打通就掉线。
    expect(getSessionKey()?.issuedAt).toBe(oldIssuedAt);
    expect(readSessionSecrets()?.delegationSig).toBe(oldSig);
    expect(oldSig.every((byte) => byte === 0)).toBe(false);
    expect((newSig as unknown as Uint8Array).every((byte) => byte === 0)).toBe(true);
  });

  test('run 抛异常也把旧会话装回，异常照常抛出', async () => {
    await establishRoot();
    const oldIssuedAt = getSessionKey()?.issuedAt;

    await expect(
      replaceSessionKey(async () => {
        throw new Error('argon2 out of memory');
      }, Boolean)
    ).rejects.toThrow('argon2 out of memory');

    expect(getSessionKey()?.issuedAt).toBe(oldIssuedAt as number);
  });

  test('替换期间对外仍是旧会话：私钥材料读不到，但没有登出', async () => {
    await establishRoot();
    const oldIssuedAt = getSessionKey()?.issuedAt as number;
    let during: unknown = 'unset';
    let secretsDuring: unknown = 'unset';
    let pendingDuring = false;
    await replaceSessionKey(
      async () => {
        during = getSessionKey();
        secretsDuring = readSessionSecrets();
        pendingDuring = isSessionReplacementPending();
        return { ok: false } as const;
      },
      () => false
    );
    expect(pendingDuring).toBe(true);
    // 盘上那条旧记录一直在、服务端也没撤销它：这段窗口里「还登录着吗」的答案必须是「是」，
    // 否则路由守卫会把正在改密的用户踢去登录页。
    expect((during as { issuedAt: number } | null)?.issuedAt).toBe(oldIssuedAt);
    // 但签名材料绝不回退成旧的：替换期间要签的是新 delegation。
    expect(secretsDuring).toBeNull();
    expect(hasSessionKey()).toBe(true);
    expect(isSessionReplacementPending()).toBe(false);
  });

  test('替换期间登出：旧会话不再对外可见，替换整体作废', async () => {
    await establishRoot();
    let during: unknown = 'unset';
    await replaceSessionKey(
      async () => {
        await clearSessionKey();
        during = getSessionKey();
        return { ok: false } as const;
      },
      () => false
    );
    expect(during).toBeNull();
    expect(hasSessionKey()).toBe(false);
  });

  test('`whenSessionReplacementSettled()` 在替换落定之前不 resolve', async () => {
    await establishRoot();
    const settledOrder: string[] = [];
    let duringTick: string[] = ['unset'];
    let settled: Promise<void> = Promise.resolve();
    await replaceSessionKey(
      async () => {
        settled = whenSessionReplacementSettled().then(() => {
          settledOrder.push(`${hasSessionKey()}/${isSessionReplacementPending()}`);
        });
        // 排空两轮微任务：替换还没落定，它就不该 resolve。
        await Promise.resolve();
        await Promise.resolve();
        duringTick = [...settledOrder];
        return { ok: false } as const;
      },
      () => false
    );
    await settled;
    // 没有进行中的替换时立刻 resolve。
    await whenSessionReplacementSettled();
    expect(duringTick).toEqual([]);
    expect(settledOrder).toEqual(['true/false']);
  });
});

describe('重叠的 replaceSessionKey', () => {
  const adoptNew = (now: number) =>
    establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: false,
      now,
    });

  function gate() {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  for (const firstOutcome of ['失败', '抛异常', '登出'] as const) {
    test(`前一次${firstOutcome}：后一次等它落定才开始，新会话完好`, async () => {
      await establishRoot();
      const base = getSessionKey()?.issuedAt as number;
      const { open, opened } = gate();
      const order: string[] = [];
      const first = replaceSessionKey(
        async () => {
          await opened;
          await adoptNew(base + 1000);
          order.push('first-done');
          if (firstOutcome === '抛异常') throw new Error('boom');
          if (firstOutcome === '登出') await clearSessionKey();
          return { ok: false };
        },
        (value) => value.ok
      ).catch(() => undefined);
      const second = replaceSessionKey(
        async () => {
          order.push('second-start');
          await adoptNew(base + 2000);
          return { ok: true };
        },
        (value) => value.ok
      );
      await Promise.resolve();
      open();
      await Promise.all([first, second]);

      expect(order).toEqual(['first-done', 'second-start']);
      expect(getSessionKey()?.issuedAt).toBe(base + 2000);
      const sig = readSessionSecrets()?.delegationSig as Uint8Array;
      expect(sig.every((byte) => byte === 0)).toBe(false);
      expect(isSessionReplacementPending()).toBe(false);
    });
  }

  test('三次同时发起也逐个进行，都能落定', async () => {
    let running = 0;
    let peak = 0;
    const once = () =>
      replaceSessionKey(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running -= 1;
        return false;
      }, Boolean);
    await Promise.all([once(), once(), once()]);
    expect(peak).toBe(1);
    expect(isSessionReplacementPending()).toBe(false);
  });
});

describe('resumeSessionAfterPasswordChange', () => {
  const NEW_KDF = {
    salt: encodeBase64url(fill(16, 0x05)),
    memory_kib: 64,
    iterations: 1,
    parallelism: 1,
  };

  test('登录成功后换成新会话（新 delegation 由新根钥签）', async () => {
    await establishRoot();
    const oldIssuedAt = getSessionKey()?.issuedAt as number;
    const { api, captured } = mockApi({});

    const result = await resumeSessionAfterPasswordChange({
      api,
      uid: UID,
      password: 'new-secret',
      kdfParams: {
        salt: encodeBase64url(fill(16, 0x05)),
        memory_kib: 64,
        iterations: 1,
        parallelism: 1,
      },
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: false,
    });

    expect(result).toEqual({ ok: true });
    expect(captured.loginCalls.map((row) => row.nodeId)).toEqual(['self']);
    expect(getSessionKey()?.issuedAt).not.toBe(oldIssuedAt);
  }, 20000);

  test('开了 TOTP 且当场给了码：新会话带着 totp 字段登录成功', async () => {
    await establishRoot({ hasTotp: true, totpCode: '111111' });
    const { api, captured } = mockApi({});

    const result = await resumeSessionAfterPasswordChange({
      api,
      uid: UID,
      password: 'new-secret',
      kdfParams: NEW_KDF,
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: true,
      totpCode: '123456',
    });

    expect(result).toEqual({ ok: true });
    const totp = (captured.loginCalls[0].body as { totp?: { code: string; k_totp: string } }).totp;
    expect(totp?.code).toBe('123456');
    expect(decodeBase64url(totp?.k_totp ?? '')).toHaveLength(32);
    expect(getSessionKey()?.hasTotp).toBe(true);
  }, 20000);

  test('验证码不对：node 拒绝这次登录，已被撤销的旧会话一起清掉', async () => {
    await establishRoot({ hasTotp: true, totpCode: '111111' });
    const { api } = mockApi({ loginStatus: () => 401, loginErrorCode: 'TOTP_INVALID' });

    const result = await resumeSessionAfterPasswordChange({
      api,
      uid: UID,
      password: 'new-secret',
      kdfParams: NEW_KDF,
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: true,
      totpCode: '000000',
    });

    expect(result).toEqual({ ok: false, code: 'TOTP_INVALID' });
    expect(getSessionKey()).toBeNull();
  }, 20000);

  test('开了 TOTP 却没给码：TOTP_REQUIRED，一个请求都不发，旧会话清掉', async () => {
    await establishRoot({ hasTotp: true, totpCode: '111111' });
    const { api, captured } = mockApi({});

    const result = await resumeSessionAfterPasswordChange({
      api,
      uid: UID,
      password: 'new-secret',
      kdfParams: NEW_KDF,
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: true,
    });

    expect(result).toEqual({ ok: false, code: 'TOTP_REQUIRED' });
    expect(captured.challengeCalls).toHaveLength(0);
    expect(captured.loginCalls).toHaveLength(0);
    expect(getSessionKey()).toBeNull();
  }, 20000);

  test('entry 公钥被掉包：整次替换作废，旧会话也不留下', async () => {
    await establishRoot();
    const { api } = mockApi({ entryPkInList: fill(32, 0x77) });

    const result = await resumeSessionAfterPasswordChange({
      api,
      uid: UID,
      password: 'new-secret',
      kdfParams: NEW_KDF,
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: false,
    });

    // 出示的不是被签发过的那把钥：宁可退回登录页，也不让用户带着不可信的会话继续。
    expect(result).toEqual({ ok: false, code: 'NODE_PK_MISMATCH' });
    expect(getSessionKey()).toBeNull();
  }, 20000);

  test('重新登录失败：清理在落定之前做完，等在后面的那次登录不受影响', async () => {
    await establishRoot();
    const { api } = mockApi({ loginStatus: () => 401 });

    const resuming = resumeSessionAfterPasswordChange({
      api,
      uid: UID,
      password: 'new-secret',
      kdfParams: {
        salt: encodeBase64url(fill(16, 0x05)),
        memory_kib: 64,
        iterations: 1,
        parallelism: 1,
      },
      entryNodeId: ENTRY,
      rootEpoch: 1,
      hasTotp: false,
    });

    const later = replaceSessionKey(async () => {
      expect(getSessionKey()).toBeNull();
      await establishRoot();
      return true;
    }, Boolean);

    expect(await resuming).toEqual({ ok: false, code: 'BAD_SIGNATURE' });
    await later;
    expect(hasSessionKey()).toBe(true);
  }, 20000);
});

describe('loginToNode', () => {
  test('登录签名可被共享验签器验证，delegation 由根钥签发', async () => {
    await establishRoot();
    const { api, captured } = mockApi({});
    const result = await loginToNode(NODE_A, { api });
    expect(result).toEqual({ ok: true });

    const body = captured.login as Record<string, string>;
    const delegation = decodeDelegation(decodeBase64url(body.delegation));
    expect(
      verifyDelegation(delegation, decodeBase64url(body.delegation_sig), {
        rootPublicKey: ROOT_PUBLIC_KEY,
        now: Date.now(),
      }).ok
    ).toBe(true);

    const login = decodeLogin(decodeBase64url(body.login));
    expect(
      verifyLogin(login, decodeBase64url(body.sig), delegation.sess_pk, {
        challengeId: `c-${NODE_A}`,
        nonce: NONCE,
        target: NODE_A,
        targetPk: NODE_A_PK,
        uid: UID,
        entry: ENTRY,
      })
    ).toEqual({ ok: true });
  });

  test('传入已在途的 challenge 不再另取一次', async () => {
    await establishRoot();
    const { api, captured } = mockApi({ nodes: [{ id: NODE_A, publicKey: NODE_A_PK }] });
    const challenge = api.challenge(NODE_A, UID);
    expect(await loginToNode(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK), challenge })).toEqual(
      {
        ok: true,
      }
    );
    expect(captured.challengeCalls).toEqual([NODE_A]);
  });

  test('目标公钥与 mesh 列表不一致时中止，不发送 login', async () => {
    await establishRoot();
    const { api, captured } = mockApi({ nodePkOverride: { [NODE_A]: fill(32, 0x99) } });
    const result = await loginToNode(NODE_A, { api });
    expect(result).toEqual({ ok: false, code: 'NODE_PK_MISMATCH' });
    expect(captured.loginCalls).toHaveLength(0);
  });

  test('没有会话钥时直接失败', async () => {
    const { api } = mockApi({});
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'NO_SESSION_KEY' });
  });

  test('mesh 列表里没有该 node 时报 UNKNOWN_NODE', async () => {
    await establishRoot();
    const { api } = mockApi({});
    expect(await loginToNode(NODE_UNKNOWN, { api })).toEqual({ ok: false, code: 'UNKNOWN_NODE' });
  });

  test('列表 / challenge / login 任一网络失败都映射成 NETWORK_ERROR', async () => {
    await establishRoot();
    const offline = { ok: false, code: 'NETWORK_ERROR' };
    for (const match of [
      (url: string) => url === '/api/mesh/nodes',
      (url: string) => url.endsWith('/challenge'),
      (url: string) => url.endsWith('/login'),
    ]) {
      expect(await loginToNode(NODE_A, { api: mockApi({ offline: match }).api })).toEqual(offline);
    }
  });

  test('后端返回的 code 原样透出', async () => {
    await establishRoot();
    const { api } = mockApi({ loginStatus: () => 401 });
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'BAD_SIGNATURE' });
  });
});

describe('TOTP 只在 method=root 且用户开了 TOTP 时下发', () => {
  test('root + 已开 TOTP + 有验证码 → 带 totp 字段', async () => {
    await establishRoot({ hasTotp: true, totpCode: '123456' });
    const { api, captured } = mockApi({});
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: true });
    const totp = (captured.login as { totp?: { code: string; k_totp: string } }).totp;
    expect(totp?.code).toBe('123456');
    expect(decodeBase64url(totp?.k_totp ?? '')).toHaveLength(32);
  });

  test('未开 TOTP → 不带 totp 字段', async () => {
    await establishRoot();
    const { api, captured } = mockApi({});
    await loginToNode(NODE_A, { api });
    expect((captured.login as { totp?: unknown }).totp).toBeUndefined();
  });

  test('已开 TOTP 但没有验证码 → TOTP_REQUIRED，且不发请求', async () => {
    await establishRoot({ hasTotp: true });
    const { api, captured } = mockApi({});
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'TOTP_REQUIRED' });
    expect(captured.challengeCalls).toHaveLength(0);
  });
});

describe('loginSelf', () => {
  test('只登录 self，随后拉一次 mesh 列表核对本机公钥——不再对其余 node fan-out', async () => {
    await establishRoot();
    const { api, captured } = mockApi({
      nodes: [
        { id: NODE_A, publicKey: NODE_A_PK },
        { id: NODE_B, publicKey: NODE_B_PK },
      ],
    });

    expect(await loginSelf({ api })).toEqual({ ok: true });
    expect(captured.loginCalls.map((row) => row.nodeId)).toEqual(['self']);
    expect(captured.challengeCalls).toEqual(['self']);
    expect(captured.meshListCalls).toBe(1);
  });

  test('self 登录失败时原样返回后端的码，且不拉 mesh 列表', async () => {
    await establishRoot();
    const { api, captured } = mockApi({ loginStatus: () => 401 });
    expect(await loginSelf({ api })).toEqual({ ok: false, code: 'BAD_SIGNATURE' });
    expect(captured.meshListCalls).toBe(0);
  });

  test('mesh 列表拉不到 → NODE_LIST_FAILED（不能当成登录完成）', async () => {
    await establishRoot();
    const { api } = mockApi({ meshListStatus: 500 });
    expect(await loginSelf({ api })).toEqual({ ok: false, code: 'NODE_LIST_FAILED' });
  });

  test('entry 公钥被掉包时清掉会话钥并报 NODE_PK_MISMATCH', async () => {
    await establishRoot();
    const { api } = mockApi({ entryPkInList: fill(32, 0x77) });
    expect(await loginSelf({ api })).toEqual({ ok: false, code: 'NODE_PK_MISMATCH' });
    expect(getSessionKey()).toBeNull();
  });

  test('一次性 TOTP 码用完即清：后续按需登录只能回登录页重新输码', async () => {
    await establishRoot({ hasTotp: true, totpCode: '654321' });
    const { api } = mockApi({});
    expect(await loginSelf({ api })).toEqual({ ok: true });
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'TOTP_REQUIRED' });
  });

  test('成功后把 mesh store 里 entry 那一行标成已登录', async () => {
    await establishRoot();
    setMeshNodesStateForTest({
      entryNodeId: ENTRY,
      nodes: [meshRow(ENTRY, ENTRY_PK), meshRow(NODE_A, NODE_A_PK)],
    });
    const { api } = mockApi({});
    await loginSelf({ api });
    expect(getMeshNodesState().nodes.find((node) => node.id === ENTRY)?.loggedIn).toBe(true);
    expect(getMeshNodesState().nodes.find((node) => node.id === NODE_A)?.loggedIn).toBe(false);
  });
});

describe('ensureNodeLogin', () => {
  test('并发调用共享同一次登录请求（单飞）', async () => {
    await establishRoot();
    const { api, captured } = mockApi({ nodes: [{ id: NODE_A, publicKey: NODE_A_PK }] });
    const [first, second] = await Promise.all([
      ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) }),
      ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) }),
    ]);
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(captured.loginCalls).toHaveLength(1);
  });

  test('成功后把该 node 在 mesh store 里标成已登录', async () => {
    await establishRoot();
    setMeshNodesStateForTest({
      entryNodeId: ENTRY,
      nodes: [meshRow(ENTRY, ENTRY_PK), meshRow(NODE_A, NODE_A_PK)],
    });
    const { api } = mockApi({ nodes: [{ id: NODE_A, publicKey: NODE_A_PK }] });
    expect(await ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) })).toEqual({
      ok: true,
    });
    expect(getMeshNodesState().nodes.find((node) => node.id === NODE_A)?.loggedIn).toBe(true);
  });

  test('失败不标已登录，并把码交给调用方', async () => {
    await establishRoot();
    setMeshNodesStateForTest({ entryNodeId: ENTRY, nodes: [meshRow(NODE_A, NODE_A_PK)] });
    const { api } = mockApi({
      nodes: [{ id: NODE_A, publicKey: NODE_A_PK }],
      loginStatus: () => 401,
    });
    expect(await ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) })).toEqual({
      ok: false,
      code: 'BAD_SIGNATURE',
    });
    expect(getMeshNodesState().nodes.find((node) => node.id === NODE_A)?.loggedIn).toBe(false);
  });

  test('会话钥不在内存里时立刻返回 NO_SESSION_KEY，一个请求都不发', async () => {
    clearSessionKey();
    const { api, captured } = mockApi({});
    expect(await ensureNodeLogin(NODE_A, { api })).toEqual({ ok: false, code: 'NO_SESSION_KEY' });
    expect(captured.challengeCalls).toHaveLength(0);
  });

  test('登录 chunk 拉不下来时返回 NETWORK_ERROR，下一次调用重新加载', async () => {
    await establishRoot();
    setMeshNodesStateForTest({ entryNodeId: ENTRY, nodes: [meshRow(NODE_A, NODE_A_PK)] });
    let loads = 0;
    setLoginLoaderForTest(() => {
      loads += 1;
      return loads === 1
        ? Promise.reject(new Error('Failed to fetch dynamically imported module'))
        : Promise.resolve({ loginToNode: async () => ({ ok: true }) as const });
    });

    expect(await ensureNodeLogin(NODE_A)).toEqual({ ok: false, code: 'NETWORK_ERROR' });
    expect(getMeshNodesState().nodes.find((node) => node.id === NODE_A)?.loggedIn).toBe(false);

    expect(await ensureNodeLogin(NODE_A)).toEqual({ ok: true });
    expect(loads).toBe(2);
    expect(getMeshNodesState().nodes.find((node) => node.id === NODE_A)?.loggedIn).toBe(true);
  });

  test('并发调用只加载一次实现、只登录一次', async () => {
    await establishRoot();
    let loads = 0;
    let logins = 0;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setLoginLoaderForTest(async () => {
      loads += 1;
      await gate;
      return {
        loginToNode: async () => {
          logins += 1;
          return { ok: true } as const;
        },
      };
    });

    const first = ensureNodeLogin(NODE_A);
    const second = ensureNodeLogin(NODE_A);
    expect(second).toBe(first);
    release();
    expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
    expect(loads).toBe(1);
    expect(logins).toBe(1);
  });

  test('同一份在途登录被两个调用方 await：失败只记一笔，退避不跳级', async () => {
    // 生产触发组合：设备页分组与侧边栏同时挂着这台 node 的门闸（或 StrictMode 把 effect 跑两遍）。
    // 请求本身被 `nodeLoginsInFlight` 合并成一次，记账也必须只有一次——否则 `attempts` 直接是 2，
    // 第一档 3–6 秒退避被吃掉，8 次自动重试的额度按 `.then` 个数扣。
    const scheduled: number[] = [];
    setNodeLoginRetryTimersForTest({
      schedule: (_fn, ms) => {
        scheduled.push(ms);
        return scheduled.length;
      },
      cancel: () => undefined,
      random: () => 0,
    });
    await establishRoot();
    setLoginLoaderForTest(async () => ({
      loginToNode: async () => ({ ok: false, code: 'NODE_UNREACHABLE' }) as const,
    }));

    const first = ensureNodeLogin(NODE_A);
    const second = ensureNodeLogin(NODE_A);
    expect(second).toBe(first);
    expect(await Promise.all([first, second])).toEqual([
      { ok: false, code: 'NODE_UNREACHABLE' },
      { ok: false, code: 'NODE_UNREACHABLE' },
    ]);

    expect(getNodeLoginFailure(NODE_A)).toEqual({
      code: 'NODE_UNREACHABLE',
      kind: 'unreachable',
      attempts: 1,
      retrying: true,
    });
    expect(scheduled).toEqual([LOGIN_RETRY_FIRST_MS]);
  });

  test('成功也只记一笔：两个调用方 await 完，失败记录被清掉', async () => {
    setNodeLoginRetryTimersForTest({
      schedule: () => null,
      cancel: () => undefined,
      random: () => 0,
    });
    await establishRoot();
    setLoginLoaderForTest(async () => ({
      loginToNode: async () => ({ ok: false, code: 'NODE_UNREACHABLE' }) as const,
    }));
    await ensureNodeLogin(NODE_A);
    expect(getNodeLoginFailure(NODE_A)?.attempts).toBe(1);

    resetNodeLoginsForTest();
    setLoginLoaderForTest(async () => ({ loginToNode: async () => ({ ok: true }) as const }));
    const a = ensureNodeLogin(NODE_A);
    const b = ensureNodeLogin(NODE_A);
    await Promise.all([a, b]);
    expect(getNodeLoginFailure(NODE_A)).toBeNull();
  });

  test('登录 chunk 落地前就发出 challenge，且只发一次', async () => {
    await establishRoot();
    let releaseChunk = (): void => {};
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    setLoginLoaderForTest(async () => {
      await chunkGate;
      return import('./session-login');
    });
    const { api, captured } = mockApi({ nodes: [{ id: NODE_A, publicKey: NODE_A_PK }] });
    const pending = ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) });
    await Promise.resolve();
    await Promise.resolve();
    expect(captured.challengeCalls).toEqual([NODE_A]);
    releaseChunk();
    expect(await pending).toEqual({ ok: true });
    expect(captured.challengeCalls).toEqual([NODE_A]);
    expect(captured.loginCalls).toHaveLength(1);
  });

  test(`同一会话钥下多 node 登录扇出上限为 ${NODE_LOGIN_FANOUT}`, async () => {
    await establishRoot();
    const NODE_C = '0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c';
    const NODE_D = '0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d';
    let releaseChunk = (): void => {};
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    setLoginLoaderForTest(async () => {
      await chunkGate;
      return { loginToNode: async () => ({ ok: true }) as const };
    });
    const { api, captured } = mockApi({
      nodes: [
        { id: NODE_A, publicKey: NODE_A_PK },
        { id: NODE_B, publicKey: NODE_B_PK },
        { id: NODE_C, publicKey: fill(32, 0xc0) },
        { id: NODE_D, publicKey: fill(32, 0xd0) },
      ],
    });
    const ids = [NODE_A, NODE_B, NODE_C, NODE_D];
    const pending = ids.map((id) => ensureNodeLogin(id, { api, node: meshRow(id, NODE_A_PK) }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(captured.challengeCalls).toHaveLength(NODE_LOGIN_FANOUT);
    releaseChunk();
    expect(await Promise.all(pending)).toEqual(ids.map(() => ({ ok: true })));
  });
});

describe('登录记账只有一个写入点', () => {
  test('调用方不得自己记账：重复记一笔就会把退避阶梯按 .then 个数翻倍', async () => {
    const read = (path: string) => Bun.file(`${import.meta.dir}/${path}`).text();
    for (const file of ['use-node-login.ts', 'NodeLoginButton.tsx', 'NodeRetryConnectButton.tsx']) {
      const text = await read(file);
      expect(`${file}:noteNodeLoginFailure=${text.includes('noteNodeLoginFailure')}`).toBe(
        `${file}:noteNodeLoginFailure=false`
      );
      expect(`${file}:noteNodeLoginSuccess=${text.includes('noteNodeLoginSuccess')}`).toBe(
        `${file}:noteNodeLoginSuccess=false`
      );
    }
    // 升级的补登路径同样只能靠 `ensureNodeLogin` 记账（状态机与它下面的 REST 层都不许自己记）。
    for (const file of ['use-node-upgrade.ts', 'upgrade-io.ts']) {
      const upgrade = await read(`../node/upgrade/${file}`);
      expect(`${file}:noteNodeLogin=${upgrade.includes('noteNodeLogin')}`).toBe(
        `${file}:noteNodeLogin=false`
      );
    }
    // 唯一的写入点就在这个 store 里。
    expect((await read('session-key-store.ts')).includes('noteNodeLoginFailure')).toBe(true);
  });
});

describe('retryNodeConnection（「重试连接」按钮的两步）', () => {
  test('阶梯归零 + 重发一次登录：节点表没有门闸，只抹记录不会有人替它重发', async () => {
    const scheduled: number[] = [];
    setNodeLoginRetryTimersForTest({
      schedule: (_fn, ms) => {
        scheduled.push(ms);
        return scheduled.length;
      },
      cancel: () => undefined,
      random: () => 0,
    });
    await establishRoot();
    let logins = 0;
    setLoginLoaderForTest(async () => ({
      loginToNode: async () => {
        logins += 1;
        return { ok: false, code: 'NODE_UNREACHABLE' } as const;
      },
    }));

    await ensureNodeLogin(NODE_A);
    resetNodeLoginsForTest();
    await ensureNodeLogin(NODE_A);
    expect(getNodeLoginFailure(NODE_A)?.attempts).toBe(2);
    expect(scheduled).toEqual([LOGIN_RETRY_FIRST_MS, LOGIN_RETRY_FIRST_MS * 2]);

    const { retryNodeConnection } = await import('./NodeRetryConnectButton');
    resetNodeLoginsForTest();
    await retryNodeConnection(NODE_A);
    // 真的又发了一次登录，且阶梯从第一档重新起步。
    expect(logins).toBe(3);
    expect(getNodeLoginFailure(NODE_A)?.attempts).toBe(1);
    expect(scheduled).toEqual([
      LOGIN_RETRY_FIRST_MS,
      LOGIN_RETRY_FIRST_MS * 2,
      LOGIN_RETRY_FIRST_MS,
    ]);
  });
});

describe('常驻模块的静态依赖', () => {
  test('只动态加载 ./session-login，不静态拖入 argon2 / 椭圆曲线（否则会回到首屏 chunk）', async () => {
    const scan = async (file: string) =>
      new Bun.Transpiler({ loader: file.endsWith('x') ? 'tsx' : 'ts' }).scanImports(
        await Bun.file(`${import.meta.dir}/${file}`).text()
      );
    const store = await scan('session-key-store.ts');
    expect(store.find((entry) => entry.path === './session-login')?.kind).toBe('dynamic-import');
    expect(store.map((entry) => entry.path)).not.toContain('@vibeterm/shared/auth');

    // 侧边栏 / 路由边界这两条常驻入口也只能碰 store，不能直接引实现。
    for (const file of ['NodeLoginButton.tsx', 'NodeRetryConnectButton.tsx', 'use-node-login.ts']) {
      const paths = (await scan(file)).map((entry) => entry.path);
      expect(paths).not.toContain('./session-login');
      expect(paths).not.toContain('@vibeterm/shared/auth');
    }
  });
});

describe('selectPasskeyCredential', () => {
  const A = { id: 'cred-a' };
  const B = { id: 'cred-b' };
  const passkeys = [
    {
      credential_id: 'cred-a',
      name: 'A',
      rp_id: 'node-a.example',
      origin: 'https://node-a.example',
    },
    {
      credential_id: 'cred-b',
      name: 'B',
      rp_id: 'node-b.example',
      origin: 'https://node-b.example',
    },
  ];

  test('按当前 origin 选，而不是列表第一把', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [A, B],
        passkeys,
        origin: 'https://node-b.example',
      })
    ).toEqual({ kind: 'bind', credentialId: 'cred-b' });
  });

  test('当前 origin 没有可用凭证时返回 none（不拿别的 origin 的凑数）', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [A, B],
        passkeys,
        origin: 'https://node-c.example',
      })
    ).toEqual({ kind: 'none' });
  });

  test('rp_id 相同但端口不同（origin 不等）同样不可用', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [A],
        passkeys: [
          {
            credential_id: 'cred-a',
            name: 'A',
            rp_id: 'node-a.example',
            origin: 'https://node-a.example:8443',
          },
        ],
        origin: 'https://node-a.example',
      })
    ).toEqual({ kind: 'none' });
  });

  test('拿不到 passkey 元数据（登录前无会话）时信后端的过滤结果', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [B],
        passkeys: null,
        origin: 'https://node-b.example',
      })
    ).toEqual({ kind: 'bind', credentialId: 'cred-b' });
  });

  test('没有元数据且候选不止一把：原样交给浏览器，绝不取第一把', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [A, B],
        passkeys: null,
        origin: 'https://node-b.example',
      })
    ).toEqual({ kind: 'browser', allowCredentials: [A, B] });
  });

  test('同一 origin 有多把时也交给浏览器选（只把范围收到该 origin）', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [A, B],
        passkeys: [
          { credential_id: 'cred-a', name: 'A', rp_id: 'n.example', origin: 'https://n.example' },
          { credential_id: 'cred-b', name: 'B', rp_id: 'n.example', origin: 'https://n.example' },
        ],
        origin: 'https://n.example',
      })
    ).toEqual({ kind: 'browser', allowCredentials: [A, B] });
  });

  test('显式指定的凭证必须在 allowCredentials 里', () => {
    expect(
      selectPasskeyCredential({
        allowCredentials: [A],
        passkeys,
        origin: 'https://node-a.example',
        preferredId: 'cred-b',
      })
    ).toEqual({ kind: 'none' });
  });
});

// ---------------------------------------------------------------------------
// passkey 登录：sk_sess 的所有权 + 后端 origin 过滤的 404（B2-8）
// ---------------------------------------------------------------------------

function passkeyApi(options: {
  optionsStatus?: number;
  optionsBody?: unknown;
  allowCredentials?: { id: string }[];
}): { api: AuthApi; calls: number } {
  const state = { calls: 0 };
  const client = new ApiClient('', (url) => {
    if (url === '/api/auth/passkey/login/options') {
      state.calls += 1;
      const status = options.optionsStatus ?? 200;
      if (status !== 200) {
        return Promise.resolve(Response.json(options.optionsBody ?? {}, { status }));
      }
      return Promise.resolve(
        Response.json({
          challenge: encodeBase64url(fill(32, 0x77)),
          rpId: 'node.example',
          allowCredentials: (options.allowCredentials ?? [{ id: 'cred-a' }]).map((row) => ({
            id: row.id,
            type: 'public-key',
          })),
        })
      );
    }
    if (url === '/api/auth/passkeys') {
      return Promise.resolve(new Response('unauthorized', { status: 401 }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  });
  return {
    api: new AuthApi(client),
    get calls() {
      return state.calls;
    },
  };
}

describe('establishSessionFromPasskey', () => {
  afterEach(() => clearSessionKey());

  test('仪式失败（本环境没有 WebAuthn，等价于用户取消）时 sk_sess 立刻清零', async () => {
    const { api } = passkeyApi({});
    const secretKey = fill(64, 0x9a);

    await expect(
      establishSessionFromPasskey({
        uid: UID,
        entryNodeId: ENTRY,
        api,
        origin: 'https://node.example',
        passkeys: null,
        generateSessionKeyPair: () => ({ publicKey: fill(32, 0x9b), secretKey }),
      })
    ).rejects.toThrow();

    expect(secretKey.every((byte) => byte === 0)).toBe(true);
    expect(hasSessionKey()).toBe(false);
  });

  test('本 origin 没有可用 passkey（404 NO_PASSKEY_FOR_ORIGIN）：可判别错误 + 清零，不回退', async () => {
    const { api } = passkeyApi({
      optionsStatus: 404,
      optionsBody: { code: 'NO_PASSKEY_FOR_ORIGIN' },
    });
    const secretKey = fill(64, 0x8a);

    const error = await establishSessionFromPasskey({
      uid: UID,
      entryNodeId: ENTRY,
      api,
      origin: 'https://node.example',
      passkeys: null,
      generateSessionKeyPair: () => ({ publicKey: fill(32, 0x8b), secretKey }),
    }).then(
      () => null,
      (err: unknown) => err
    );

    expect((error as { code?: string })?.code).toBe('NO_PASSKEY_FOR_ORIGIN');
    expect(secretKey.every((byte) => byte === 0)).toBe(true);
    expect(hasSessionKey()).toBe(false);
  });

  test('已知元数据里本 origin 一把都没有：不去做仪式，直接报「本入口没有可用 passkey」', async () => {
    const passkey = passkeyApi({ allowCredentials: [{ id: 'cred-a' }] });
    const { api } = passkey;

    const error = await establishSessionFromPasskey({
      uid: UID,
      entryNodeId: ENTRY,
      api,
      origin: 'https://other.example',
      passkeys: [
        {
          credential_id: 'cred-a',
          name: 'A',
          rp_id: 'node.example',
          origin: 'https://node.example',
        },
      ],
      generateSessionKeyPair: () => ({ publicKey: fill(32, 0x7b), secretKey: fill(64, 0x7a) }),
    }).then(
      () => null,
      (err: unknown) => err
    );

    expect((error as { code?: string })?.code).toBe('PASSKEY_CREDENTIAL_UNKNOWN');
    // 只有那次探测 options：绑定凭证的第二次请求与仪式都不该发生
    expect(passkey.calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 密码登录的通行密钥二次验证（O1）
// ---------------------------------------------------------------------------

const CRED_A = 'cred-a';

function fakeAssertion(credentialId: string): AuthenticationResponseJSON {
  return {
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: encodeBase64url(fill(8, 0xc1)),
      authenticatorData: encodeBase64url(fill(8, 0xc2)),
      signature: encodeBase64url(fill(8, 0xc3)),
    },
  };
}

interface SecondFactorApi {
  api: AuthApi;
  optionsCalls: { uid: string; delegation: string }[];
  loginBodies: Record<string, unknown>[];
}

/** entry（self）一台就够：options + challenge + login，login 的结果按次数给。 */
function secondFactorApi(
  options: {
    optionsStatus?: number;
    optionsBody?: unknown;
    allowCredentials?: { id: string }[];
    /** 第 n 次（从 1 起）登录的结果码；返回 undefined 即 200。 */
    loginCode?: (call: number) => string | undefined;
  } = {}
): SecondFactorApi {
  const state: SecondFactorApi = {
    api: null as unknown as AuthApi,
    optionsCalls: [],
    loginBodies: [],
  };
  const client = new ApiClient('', (url, init) => {
    if (url === '/api/auth/passkey/login/options') {
      const body = JSON.parse(String(init?.body)) as { uid: string; delegation: string };
      state.optionsCalls.push(body);
      const status = options.optionsStatus ?? 200;
      if (status !== 200) {
        return Promise.resolve(Response.json(options.optionsBody ?? {}, { status }));
      }
      return Promise.resolve(
        Response.json({
          challenge: encodeBase64url(fill(32, 0x77)),
          rpId: 'node.example',
          allowCredentials: (options.allowCredentials ?? [{ id: CRED_A }]).map((row) => ({
            id: row.id,
            type: 'public-key',
          })),
        })
      );
    }
    if (url === '/api/auth/challenge') {
      return Promise.resolve(
        Response.json({
          challenge_id: `c-${state.loginBodies.length}`,
          nonce: encodeBase64url(NONCE),
          nodePk: encodeBase64url(ENTRY_PK),
        })
      );
    }
    if (url === '/api/auth/login') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      state.loginBodies.push(body);
      const code = options.loginCode?.(state.loginBodies.length);
      if (code) return Promise.resolve(Response.json({ code }, { status: 401 }));
      return Promise.resolve(Response.json({ expires_at: 1 }));
    }
    if (url === '/api/mesh/nodes') {
      return Promise.resolve(
        Response.json({
          nodes: [
            {
              id: ENTRY,
              name: 'entry',
              publicKey: encodeBase64url(ENTRY_PK),
              online: true,
              reach: 'direct',
              version: '0.0.0',
              direct_capable: true,
              loggedIn: true,
            },
          ],
        })
      );
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  });
  state.api = new AuthApi(client);
  return state;
}

describe('密码登录的通行密钥二次验证', () => {
  afterEach(() => setPasskeyCeremonyForTest());

  test('passkeySecondFactor：建会话时做一次仪式，登录体带上 passkey', async () => {
    const backend = secondFactorApi({});
    let prompted = 0;
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));

    await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 0,
      hasTotp: false,
      passkeySecondFactor: true,
      api: backend.api,
      origin: 'https://node.example',
      onPasskeyPrompt: () => {
        prompted += 1;
      },
    });

    expect(prompted).toBe(1);
    // challenge 是对 root delegation 算的：options 收到的就是登录体里那份 delegation。
    expect(backend.optionsCalls).toHaveLength(1);
    expect(backend.optionsCalls[0].uid).toBe(UID);

    expect(await loginToNode(SELF_NODE_ID, { api: backend.api, selfBootstrap: true })).toEqual({
      ok: true,
    });
    const body = backend.loginBodies[0] as {
      delegation: string;
      passkey?: { credential_id: string; sig: string };
    };
    expect(backend.optionsCalls[0].delegation).toBe(body.delegation);
    expect(body.passkey?.credential_id).toBe(CRED_A);
    const assertion = decodePasskeyAssertion(decodeBase64url(body.passkey?.sig ?? ''));
    expect(assertion.credential_id).toBe(CRED_A);
    expect(assertion.signature).toEqual(fill(8, 0xc3));
  });

  test('同一份断言复用于其它 node：只做一次仪式', async () => {
    const backend = secondFactorApi({});
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));
    await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 0,
      hasTotp: false,
      passkeySecondFactor: true,
      api: backend.api,
      origin: 'https://node.example',
    });

    const { api, captured } = mockApi({});
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: true });
    const body = captured.login as { passkey?: { credential_id: string } };
    expect(body.passkey?.credential_id).toBe(CRED_A);
    expect(backend.optionsCalls).toHaveLength(1);
  });

  test('未开二次验证时登录体不带 passkey 字段', async () => {
    await establishRoot();
    const { api, captured } = mockApi({});
    await loginToNode(NODE_A, { api });
    expect((captured.login as { passkey?: unknown }).passkey).toBeUndefined();
  });

  // policy=either 时登录页不做仪式，只交验证码；但 mesh 里可能还有未升级的节点仍按
  // 「两者皆需」判定。那台回 PASSKEY_REQUIRED 时必须当场补一次仪式再重试，验证码照带。
  test('未升级的节点仍要断言：补一次仪式重试，两次都带同一个验证码', async () => {
    await establishRoot({ hasTotp: true, totpCode: '123456' });
    const backend = secondFactorApi({
      loginCode: (call) => (call === 1 ? 'PASSKEY_REQUIRED' : undefined),
    });
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));

    const result = await loginToNode(SELF_NODE_ID, {
      api: backend.api,
      selfBootstrap: true,
      allowPasskeyPrompt: true,
    });

    expect(result).toEqual({ ok: true });
    expect(backend.loginBodies).toHaveLength(2);
    const bodies = backend.loginBodies as {
      totp?: { code: string };
      passkey?: { credential_id: string };
    }[];
    expect(bodies[0].passkey).toBeUndefined();
    expect(bodies[1].passkey?.credential_id).toBe(CRED_A);
    expect(bodies.map((body) => body.totp?.code)).toEqual(['123456', '123456']);
  });

  // 服务端的二次验证同样按 origin 判定：本地址一把凭证都没有时它不会要求断言，
  // 前端也必须跳过这一步，否则 mode 快照一旦过期用户就永远登不进这个地址。
  test('本地址没注册通行密钥（404）：跳过二次验证，密码登录照常建立会话', async () => {
    const backend = secondFactorApi({
      optionsStatus: 404,
      optionsBody: { code: 'NO_PASSKEY_FOR_ORIGIN' },
    });
    let ceremonies = 0;
    setPasskeyCeremonyForTest(async () => {
      ceremonies += 1;
      return fakeAssertion(CRED_A);
    });

    await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 0,
      hasTotp: false,
      passkeySecondFactor: true,
      api: backend.api,
      origin: 'https://node.example',
    });

    expect(ceremonies).toBe(0);
    expect(hasSessionKey()).toBe(true);
    const { api, captured } = mockApi({});
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: true });
    expect((captured.login as { passkey?: unknown }).passkey).toBeUndefined();
  });

  test('用户取消仪式：seed 与 sk_sess 都清零，不留会话', async () => {
    const backend = secondFactorApi({});
    const seed = new Uint8Array(ROOT_SEED);
    const secretKey = fill(64, 0x5a);
    setPasskeyCeremonyForTest(() => Promise.reject(new WebAuthnError('aborted', 'cancelled')));

    await expect(
      establishSessionFromSeed(seed, {
        uid: UID,
        entryNodeId: ENTRY,
        rootEpoch: 0,
        hasTotp: false,
        passkeySecondFactor: true,
        api: backend.api,
        origin: 'https://node.example',
        generateSessionKeyPair: () => ({ publicKey: fill(32, 0x5b), secretKey }),
      })
    ).rejects.toThrow('cancelled');

    expect(seed.every((byte) => byte === 0)).toBe(true);
    expect(secretKey.every((byte) => byte === 0)).toBe(true);
    expect(hasSessionKey()).toBe(false);
  });

  test('多把候选原样交给浏览器，绝不盲取第一把', async () => {
    const backend = secondFactorApi({ allowCredentials: [{ id: CRED_A }, { id: 'cred-b' }] });
    let handed: unknown = null;
    setPasskeyCeremonyForTest(async (options) => {
      handed = options.allowCredentials;
      return fakeAssertion('cred-b');
    });

    await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 0,
      hasTotp: false,
      passkeySecondFactor: true,
      api: backend.api,
      origin: 'https://node.example',
    });

    expect(handed).toEqual([
      { id: CRED_A, type: 'public-key' },
      { id: 'cred-b', type: 'public-key' },
    ]);
    expect(readSessionSecrets()?.passkeyCredentialId).toBe('cred-b');
  });

  // 常规改密（rotate-root-keep）后重新登录的完整链路：第一次 `POST /api/auth/login` 必然
  // 撞 401 `PASSKEY_REQUIRED`（服务端据此索要二次验证）。这一下 401 曾经被全局会话拦截器
  // 当成「entry 未登录」，把整页导航到 `/login`——密码其实已经改成功、仪式也正要补做，
  // 用户却在设置面板上被踢了出去。
  test('改密后重新登录撞 PASSKEY_REQUIRED：不派发全局 401、不跳登录页', async () => {
    await establishRoot();
    const backend = secondFactorApi({
      loginCode: (call) => (call === 1 ? 'PASSKEY_REQUIRED' : undefined),
    });
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));

    const navigated: string[] = [];
    const globalPaths: string[] = [];
    const offEvent = onAuthRequired((detail) => {
      if (detail.scope === 'global') globalPaths.push(detail.path);
    });
    configureSessionInterceptor({
      navigate: (to) => navigated.push(to),
      currentLocation: () => '/settings?panel=security',
    });
    installSessionInterceptor();

    try {
      const result = await resumeSessionAfterPasswordChange({
        api: backend.api,
        uid: UID,
        password: 'new-secret',
        kdfParams: {
          salt: encodeBase64url(fill(16, 0x05)),
          memory_kib: 64,
          iterations: 1,
          parallelism: 1,
        },
        entryNodeId: ENTRY,
        rootEpoch: 1,
        hasTotp: false,
      });
      expect(result).toEqual({ ok: true });
    } finally {
      offEvent();
      uninstallSessionInterceptor();
      clearResponseHooks();
      configureSessionInterceptor({ navigate: undefined, currentLocation: undefined });
    }

    expect(backend.loginBodies).toHaveLength(2);
    expect(navigated).toEqual([]);
    expect(globalPaths).toEqual([]);
    expect(hasSessionKey()).toBe(true);
  });

  test('PASSKEY_REQUIRED（mode 快照过期）：补一次仪式后用新 challenge 重试一次', async () => {
    await establishRoot();
    const backend = secondFactorApi({
      loginCode: (call) => (call === 1 ? 'PASSKEY_REQUIRED' : undefined),
    });
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));

    const result = await loginToNode(SELF_NODE_ID, {
      api: backend.api,
      selfBootstrap: true,
      allowPasskeyPrompt: true,
    });

    expect(result).toEqual({ ok: true });
    expect(backend.loginBodies).toHaveLength(2);
    expect((backend.loginBodies[0] as { passkey?: unknown }).passkey).toBeUndefined();
    expect(
      (backend.loginBodies[1] as { passkey?: { credential_id: string } }).passkey?.credential_id
    ).toBe(CRED_A);
    // 重试必须换一份 challenge：nonce 是一次性的。
    const first = decodeLogin(decodeBase64url((backend.loginBodies[0] as { login: string }).login));
    const second = decodeLogin(
      decodeBase64url((backend.loginBodies[1] as { login: string }).login)
    );
    expect(first.challenge_id).not.toBe(second.challenge_id);
    // 断言留在会话里，别的 node 直接复用。
    expect(readSessionSecrets()?.passkeyCredentialId).toBe(CRED_A);
    expect(hasSessionKey()).toBe(true);
  });

  test('后台静默登录拿到 PASSKEY_REQUIRED：原样交回调用方，不弹仪式、不丢会话钥', async () => {
    await establishRoot();
    const backend = secondFactorApi({ loginCode: () => 'PASSKEY_REQUIRED' });
    let ceremonies = 0;
    setPasskeyCeremonyForTest(async () => {
      ceremonies += 1;
      return fakeAssertion(CRED_A);
    });

    const result = await loginToNode(SELF_NODE_ID, { api: backend.api, selfBootstrap: true });

    expect(result).toEqual({ ok: false, code: 'PASSKEY_REQUIRED' });
    expect(ceremonies).toBe(0);
    expect(backend.loginBodies).toHaveLength(1);
    expect(hasSessionKey()).toBe(true);
  });

  test('补做仪式期间登录已被放弃：signal 交给仪式，做完也不再重发登录', async () => {
    await establishRoot();
    const backend = secondFactorApi({
      loginCode: (call) => (call === 1 ? 'PASSKEY_REQUIRED' : undefined),
    });
    const page = new AbortController();
    let received: AbortSignal | undefined;
    setPasskeyCeremonyForTest(async (_options, signal) => {
      received = signal;
      page.abort();
      return fakeAssertion(CRED_A);
    });

    const result = await loginToNode(SELF_NODE_ID, {
      api: backend.api,
      selfBootstrap: true,
      allowPasskeyPrompt: true,
      signal: page.signal,
    });

    expect(result.ok).toBe(false);
    expect(received).toBe(page.signal);
    expect(backend.loginBodies).toHaveLength(1);
    expect(readSessionSecrets()?.passkeySig).toBeNull();
  });

  test('用户取消补做的仪式：交回 PASSKEY_ABORTED，不是一句「登录失败」', async () => {
    await establishRoot();
    const backend = secondFactorApi({ loginCode: () => 'PASSKEY_REQUIRED' });
    setPasskeyCeremonyForTest(() => Promise.reject(new WebAuthnError('aborted', 'cancelled')));

    const result = await loginToNode(SELF_NODE_ID, {
      api: backend.api,
      selfBootstrap: true,
      allowPasskeyPrompt: true,
    });

    expect(result).toEqual({ ok: false, code: 'PASSKEY_ABORTED' });
    expect(hasSessionKey()).toBe(true);
  });

  test('补仪式时本地址没有可用凭证：把 NO_PASSKEY_FOR_ORIGIN 交回调用方，会话钥留着', async () => {
    await establishRoot();
    const backend = secondFactorApi({
      loginCode: () => 'PASSKEY_REQUIRED',
      optionsStatus: 404,
      optionsBody: { code: 'NO_PASSKEY_FOR_ORIGIN' },
    });
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));

    const result = await loginToNode(SELF_NODE_ID, {
      api: backend.api,
      selfBootstrap: true,
      allowPasskeyPrompt: true,
    });

    expect(result).toEqual({ ok: false, code: 'NO_PASSKEY_FOR_ORIGIN' });
    expect(hasSessionKey()).toBe(true);
  });
});

describe('challenge 失败的分因（不能一律压成网络错误）', () => {
  test('429 RATE_LIMITED 原样透出：压成「检查网络后重试」会让用户继续猛点', async () => {
    await establishRoot();
    const { api, captured } = mockApi({ challengeStatus: 429, challengeCode: 'RATE_LIMITED' });
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'RATE_LIMITED' });
    expect(captured.loginCalls).toHaveLength(0);
  });

  test('网关层的非 JSON 5xx 没有业务含义，仍按 NETWORK_ERROR', async () => {
    await establishRoot();
    const { api } = mockApi({ challengeStatus: 502 });
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'NETWORK_ERROR' });
  });

  test('真的没拿到响应（断网）才是 NETWORK_ERROR', async () => {
    await establishRoot();
    const { api } = mockApi({ offline: (url) => url.endsWith('/challenge') });
    expect(await loginToNode(NODE_A, { api })).toEqual({ ok: false, code: 'NETWORK_ERROR' });
  });
});

describe('ensureNodeLogin 对已被拒的通行密钥断言', () => {
  /** 建一个带二次验证断言的会话（走完整仪式，断言真的进了 session store）。 */
  async function establishWithAssertion() {
    const backend = secondFactorApi({});
    setPasskeyCeremonyForTest(async () => fakeAssertion(CRED_A));
    await establishSessionFromSeed(new Uint8Array(ROOT_SEED), {
      uid: UID,
      entryNodeId: ENTRY,
      rootEpoch: 0,
      hasTotp: false,
      passkeySecondFactor: true,
      api: backend.api,
      origin: 'https://node.example',
    });
  }

  test('PASSKEY_INVALID：只丢断言，会话钥留着——下一次登录退化成不带二次验证', async () => {
    await establishWithAssertion();
    expect(readSessionSecrets()?.passkeyCredentialId).toBe(CRED_A);
    const sig = readSessionSecrets()?.passkeySig as Uint8Array;
    setMeshNodesStateForTest({ entryNodeId: ENTRY, nodes: [meshRow(NODE_A, NODE_A_PK)] });
    const { api, captured } = mockApi({
      nodes: [{ id: NODE_A, publicKey: NODE_A_PK }],
      loginStatus: () => 401,
      loginErrorCode: 'PASSKEY_INVALID',
    });

    expect(await ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) })).toEqual({
      ok: false,
      code: 'PASSKEY_INVALID',
    });
    // 会话钥必须活着：一台远端 node 的判决不该把整个会话清掉（1.1.8「401 即登出」）。
    expect(hasSessionKey()).toBe(true);
    // 断言本身丢干净，字节也就地清零。
    expect(readSessionSecrets()?.passkeyCredentialId).toBeNull();
    expect(readSessionSecrets()?.passkeySig).toBeNull();
    expect(sig.every((byte) => byte === 0)).toBe(true);
    // 第一次确实带了断言。
    expect(
      (captured.loginCalls[0].body as { passkey?: { credential_id: string } }).passkey
        ?.credential_id
    ).toBe(CRED_A);

    // 第二次退化成不带二次验证：服务端据此回 PASSKEY_REQUIRED，用户点一次按钮就能补仪式。
    resetNodeLoginsForTest();
    await ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) });
    expect(captured.loginCalls).toHaveLength(2);
    expect((captured.loginCalls[1].body as { passkey?: unknown }).passkey).toBeUndefined();
    expect(hasSessionKey()).toBe(true);
  });

  test('签名类失败不丢钥：远端 node 的密钥日志没同步是会自愈的临时状态', async () => {
    await establishRoot();
    setMeshNodesStateForTest({ entryNodeId: ENTRY, nodes: [meshRow(NODE_A, NODE_A_PK)] });
    const { api } = mockApi({
      nodes: [{ id: NODE_A, publicKey: NODE_A_PK }],
      loginStatus: () => 401,
      loginErrorCode: 'BAD_SIGNATURE',
    });

    expect(await ensureNodeLogin(NODE_A, { api, node: meshRow(NODE_A, NODE_A_PK) })).toEqual({
      ok: false,
      code: 'BAD_SIGNATURE',
    });
    expect(hasSessionKey()).toBe(true);
  });
});
