import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import {
  ApiClient,
  clearResponseHooks,
  getRequestPopProvider,
  setRequestPopProvider,
  withPopParam,
} from '@vibeterm/api-client';
import {
  type AuthApi,
  type AuthLoginRequest,
  configureSessionInterceptor,
  handleNodeLoginRequired,
  installSessionInterceptor,
  uninstallSessionInterceptor,
} from '@vibeterm/api-client/auth/index';
import {
  generateWebCryptoEd25519KeyPair,
  popTargetFromUrl,
  verifyPop,
} from '@vibeterm/shared/auth';
import { POP_HEADER } from '@vibeterm/shared/http/mesh-headers';
import { openSignedSocket, setWsUrlSigner } from '@vibeterm/ws-client/socket-pop';
import type { PersistedPopState } from './session-key-persistence';
import type { SessionKeySecrets } from './session-key-types';
import {
  POP_SESSION_HARD_TTL_MS,
  clearSessionPop,
  installSessionPop,
  loadPopState,
  onPopNodesChange,
  popNodeIds,
  resetSessionPopForTest,
  setPopStorageForTest,
} from './session-pop-client';
import { loginWithPop, popKeyId } from './session-pop-login';

const NODE_B = 'b'.repeat(32);
const NODE_C = 'c'.repeat(32);

interface Disk {
  record: PersistedPopState | null;
  saves: PersistedPopState[];
  clears: number;
  failSave: boolean;
}

let disk: Disk;
let keyPair: Awaited<ReturnType<typeof generateWebCryptoEd25519KeyPair>>;

function useDisk(): void {
  disk = { record: null, saves: [], clears: 0, failSave: false };
  setPopStorageForTest({
    load: () => Promise.resolve(disk.record),
    save: (record) => {
      if (disk.failSave) return Promise.resolve(false);
      disk.saves.push(record);
      disk.record = record;
      return Promise.resolve(true);
    },
    clear: () => {
      disk.clears += 1;
      disk.record = null;
      return Promise.resolve(true);
    },
  });
}

function secrets(overrides: Partial<SessionKeySecrets> = {}): SessionKeySecrets {
  return {
    sessKey: keyPair.privateKey,
    sessPk: keyPair.publicKey,
    ...overrides,
  } as SessionKeySecrets;
}

function fakeApi(ok = true) {
  const bodies: AuthLoginRequest[] = [];
  const api = {
    login: mock((_nodeId: string, body: AuthLoginRequest) => {
      bodies.push(body);
      return Promise.resolve(ok ? { ok: true, expires_at: 1 } : { ok: false, code: 'BAD' });
    }),
  };
  return { api: api as unknown as AuthApi, bodies };
}

const baseBody = {
  login: 'l',
  sig: 's',
  delegation: 'd',
  delegation_sig: 'ds',
} satisfies AuthLoginRequest;

async function login(nodeId: string, s: SessionKeySecrets = secrets(), ok = true) {
  const { api, bodies } = fakeApi(ok);
  const result = await loginWithPop(api, nodeId, baseBody, s);
  return { result, body: bodies[0] };
}

function signOf(method: string, url: string) {
  const provider = getRequestPopProvider();
  return provider?.sign(method, url) ?? null;
}

const globalWithLocation = globalThis as { location?: { host: string } };
const originalLocation = globalWithLocation.location;

beforeEach(async () => {
  globalWithLocation.location = { host: 'gw.example' };
  keyPair = await generateWebCryptoEd25519KeyPair();
  resetSessionPopForTest();
  useDisk();
  installSessionPop();
});

afterEach(() => {
  globalWithLocation.location = originalLocation;
  resetSessionPopForTest();
  setPopStorageForTest();
  setRequestPopProvider(null);
  setWsUrlSigner(null);
});

describe('登录声明 pop', () => {
  test('不可导出钥且落盘成功：请求体带 pop: true，登录成功后记为 PoP node', async () => {
    const { body } = await login('self');
    expect(body.pop).toBe(true);
    expect(popNodeIds()).toEqual(['self']);
    expect(disk.record?.nodes.self?.expiresAt).toBeGreaterThan(
      Date.now() + POP_SESSION_HARD_TTL_MS - 5_000
    );
  });

  test('@noble 回退钥（没有 CryptoKey）：不声明、不记录', async () => {
    const { body } = await login('self', secrets({ sessKey: null }));
    expect(body.pop).toBeUndefined();
    expect(popNodeIds()).toEqual([]);
    expect(disk.saves).toHaveLength(0);
  });

  test('钥没能落盘：不声明 pop', async () => {
    disk.failSave = true;
    const { body } = await login('self');
    expect(body.pop).toBeUndefined();
    expect(popNodeIds()).toEqual([]);
  });

  test('登录失败不记 PoP node', async () => {
    const { body } = await login('self', secrets(), false);
    expect(body.pop).toBe(true);
    expect(popNodeIds()).toEqual([]);
  });

  test('同一把钥再登录别的 node：沿用已有集合，不重复落盘钥', async () => {
    await login('self');
    await login(NODE_B);
    expect(popNodeIds().sort()).toEqual(['self', NODE_B].sort());
  });
});

describe('请求签名', () => {
  test('转发路径按目标节点视角规范化后验签通过，并且逐次 nonce 不同', async () => {
    await login(NODE_B);
    const url = `/n/${NODE_B}/api/files/list?path=%2Ftmp&n=1`;
    const first = await signOf('post', url);
    const second = await signOf('post', url);
    expect(first).not.toBeNull();
    expect(first).not.toBe(second);
    const target = popTargetFromUrl('POST', '/api/files/list?path=%2Ftmp&n=1');
    expect(verifyPop(keyPair.publicKey, first, target).ok).toBe(true);
  });

  test('没有 PoP 会话的 node / 没有钥：同步返回 null，请求原样发出', async () => {
    expect(signOf('GET', '/api/x')).not.toBeNull();
    await loadPopState();
    expect(signOf('GET', '/api/x')).toBeNull();
    await login(NODE_B);
    expect(signOf('GET', '/api/x')).toBeNull();
    expect(signOf('GET', `/n/${NODE_C}/api/x`)).toBeNull();
    expect(signOf('GET', `/n/${NODE_B}/api/x`)).not.toBeNull();
  });

  test('登录仪式端点与外域 URL 不签', async () => {
    await login('self');
    expect(signOf('POST', '/api/auth/login')).toBeNull();
    expect(signOf('POST', '/api/auth/challenge')).toBeNull();
    expect(signOf('GET', 'https://other.example/api/x')).toBeNull();
  });

  test('ApiClient 端到端：每次发送带 x-vibeterm-pop', async () => {
    await login('self');
    const seen: Array<string | null> = [];
    const client = new ApiClient('', (_url, init) => {
      seen.push(new Headers(init?.headers).get(POP_HEADER));
      return Promise.resolve(new Response('ok'));
    });
    await client.fetch('/api/devices');
    await client.fetch('/api/devices', { method: 'POST' });
    expect(seen.every((value) => typeof value === 'string' && value.startsWith('v1.'))).toBe(true);
    expect(seen[0]).not.toBe(seen[1]);
  });

  test('POP_INVALID：钥还在就重签重试一次', async () => {
    await login('self');
    const seen: Array<string | null> = [];
    const replies = [new Response('{"code":"POP_INVALID"}', { status: 401 }), new Response('ok')];
    const client = new ApiClient('', (_url, init) => {
      seen.push(new Headers(init?.headers).get(POP_HEADER));
      return Promise.resolve(replies.shift() as Response);
    });
    const res = await client.fetch('/api/devices', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });

  test('WS 升级 URL：追加 pop 参数，签名目标是去掉 /n 前缀的路径与其余 query', async () => {
    await login(NODE_B);
    const url = `wss://gw.example/n/${NODE_B}/ws?cid=abc`;
    let opened = '';
    const shim = openSignedSocket(url, (target) => {
      opened = target;
      return { readyState: 1 } as never;
    });
    expect(shim.readyState).toBe(0);
    for (let i = 0; i < 50 && opened === ''; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const proof = new URL(opened).searchParams.get('pop');
    expect(opened).toBe(withPopParam(url, proof as string));
    const target = popTargetFromUrl('GET', '/ws?cid=abc');
    expect(verifyPop(keyPair.publicKey, proof, target).ok).toBe(true);
  });

  test('WS：没有 PoP 会话的 node 同步直开原 URL', async () => {
    await loadPopState();
    let opened = '';
    openSignedSocket('ws://gw.example/ws?cid=1', (target) => {
      opened = target;
      return { readyState: 0 } as never;
    });
    expect(opened).toBe('ws://gw.example/ws?cid=1');
  });
});

async function otherSecrets() {
  const pair = await generateWebCryptoEd25519KeyPair();
  return { pair, secrets: secrets({ sessKey: pair.privateKey, sessPk: pair.publicKey }) };
}

describe('钥按 node 绑定', () => {
  test('新 node 用新钥登录：旧 node 仍用旧钥签名，新 node 用新钥签名', async () => {
    await login('self');
    const other = await otherSecrets();
    await login(NODE_B, other.secrets);
    expect(popNodeIds().sort()).toEqual(['self', NODE_B].sort());
    expect(Object.keys(disk.record?.keys ?? {})).toHaveLength(2);

    const selfProof = await signOf('GET', '/api/x');
    const nodeProof = await signOf('GET', `/n/${NODE_B}/api/x`);
    const target = popTargetFromUrl('GET', '/api/x');
    expect(verifyPop(keyPair.publicKey, selfProof, target).ok).toBe(true);
    expect(verifyPop(other.pair.publicKey, selfProof, target).ok).toBe(false);
    expect(verifyPop(other.pair.publicKey, nodeProof, target).ok).toBe(true);
    expect(verifyPop(keyPair.publicKey, nodeProof, target).ok).toBe(false);
  });

  test('新钥登录失败（响应不成功）：已有 node 与钥原样保留，新钥不留盘', async () => {
    await login('self');
    const before = JSON.stringify(Object.keys(disk.record?.keys ?? {}));
    const other = await otherSecrets();
    const { body } = await login(NODE_B, other.secrets, false);
    expect(body.pop).toBe(true);
    expect(popNodeIds()).toEqual(['self']);
    expect(JSON.stringify(Object.keys(disk.record?.keys ?? {}))).toBe(before);
    expect(disk.record?.nodes.self?.pk).toBe(popKeyId(keyPair.publicKey));
    const proof = await signOf('GET', '/api/x');
    expect(verifyPop(keyPair.publicKey, proof, popTargetFromUrl('GET', '/api/x')).ok).toBe(true);
  });

  test('登录请求抛错（如取消通行密钥、网络断开）同样不动已有状态', async () => {
    await login('self');
    const other = await otherSecrets();
    const api = { login: () => Promise.reject(new Error('offline')) } as unknown as AuthApi;
    await expect(loginWithPop(api, NODE_B, baseBody, other.secrets)).rejects.toThrow('offline');
    expect(popNodeIds()).toEqual(['self']);
    expect(Object.keys(disk.record?.keys ?? {})).toEqual([popKeyId(keyPair.publicKey)]);
  });

  test('第一次登录就失败：盘上不留任何记录', async () => {
    await login('self', secrets(), false);
    expect(popNodeIds()).toEqual([]);
    expect(disk.record).toBeNull();
  });

  test('钥在最后一个引用它的 node 消失时才删', async () => {
    await login('self');
    await login(NODE_B);
    const other = await otherSecrets();
    await login(NODE_C, other.secrets);
    const idA = popKeyId(keyPair.publicKey);
    const idB = popKeyId(other.pair.publicKey);
    expect(Object.keys(disk.record?.keys ?? {}).sort()).toEqual([idA, idB].sort());

    handleNodeLoginRequired('self');
    expect(Object.keys(disk.record?.keys ?? {}).sort()).toEqual([idA, idB].sort());
    handleNodeLoginRequired(NODE_B);
    expect(Object.keys(disk.record?.keys ?? {})).toEqual([idB]);
    handleNodeLoginRequired(NODE_C);
    expect(disk.record).toBeNull();
  });

  test('同一 node 用新钥重新登录：旧钥没人引用就回收', async () => {
    await login('self');
    const other = await otherSecrets();
    await login('self', other.secrets);
    expect(Object.keys(disk.record?.keys ?? {})).toEqual([popKeyId(other.pair.publicKey)]);
    expect(disk.record?.nodes.self?.pk).toBe(popKeyId(other.pair.publicKey));
  });

  test('在途登录占用的钥不会被别的 node 的回收误删', async () => {
    const other = await otherSecrets();
    const slow = new Promise<{ ok: true; expires_at: number }>((resolve) =>
      setTimeout(() => resolve({ ok: true, expires_at: 1 }), 10)
    );
    const slowApi = { login: () => slow } as unknown as AuthApi;
    const pending = loginWithPop(slowApi, NODE_B, baseBody, other.secrets);
    await login('self', secrets(), false);
    await pending;
    expect(popNodeIds()).toEqual([NODE_B]);
    expect(Object.keys(disk.record?.keys ?? {})).toEqual([popKeyId(other.pair.publicKey)]);
  });
});

describe('钥的寿命', () => {
  test('冷启动从盘上读回：恢复 PoP node，同一把钥再登录别的 node 不丢旧集合', async () => {
    await login('self');
    resetSessionPopForTest();
    await loadPopState();
    expect(popNodeIds()).toEqual(['self']);
    expect(await signOf('GET', '/api/x')).not.toBeNull();

    await login(NODE_B);
    expect(popNodeIds().sort()).toEqual(['self', NODE_B].sort());
  });

  test('读回时已过硬上限的 node 不再签名，全部过期则删盘', async () => {
    disk.record = {
      version: 2,
      keys: {
        [popKeyId(keyPair.publicKey)]: {
          privateKey: keyPair.privateKey,
          sessPk: keyPair.publicKey,
        },
      },
      nodes: { self: { pk: popKeyId(keyPair.publicKey), expiresAt: Date.now() - 1 } },
    };
    await loadPopState();
    expect(popNodeIds()).toEqual([]);
    expect(signOf('GET', '/api/x')).toBeNull();
    expect(disk.clears).toBe(1);
  });

  test('钥保留到最晚的 node 会话硬过期，与 delegation 的 18 小时无关', async () => {
    await login('self');
    const expiresAt = disk.record?.nodes.self?.expiresAt as number;
    expect(expiresAt - Date.now()).toBeGreaterThan(18 * 3_600_000);
  });

  test('登出：内存立即清零，盘上删除，之后不再签名', async () => {
    await login('self');
    const cleared = await clearSessionPop();
    expect(cleared).toBe(true);
    expect(disk.record).toBeNull();
    expect(popNodeIds()).toEqual([]);
    expect(signOf('GET', '/api/x')).toBeNull();
  });

  test('某个 node 需要重新登录：只摘掉它；最后一个也没了就连钥一起删', async () => {
    await login('self');
    await login(NODE_B);
    handleNodeLoginRequired(NODE_B);
    expect(popNodeIds()).toEqual(['self']);
    expect(disk.clears).toBe(0);
    handleNodeLoginRequired('self');
    expect(popNodeIds()).toEqual([]);
    expect(disk.clears).toBe(1);
  });

  test('canSign：被摘掉的 node 与没有钥一样返回 false，会话拦截器据此走重新登录', async () => {
    await login('self');
    await login(NODE_B);
    const provider = getRequestPopProvider();
    expect(provider?.canSign(`/n/${NODE_B}/api/x`)).toBe(true);
    handleNodeLoginRequired(NODE_B);
    expect(provider?.canSign(`/n/${NODE_B}/api/x`)).toBe(false);
  });

  test('登录成功会通知订阅方并等它完成（导航凭证在登录返回前已换发）', async () => {
    const order: string[] = [];
    const off = onPopNodesChange(async (added) => {
      if (added === null) return;
      await Promise.resolve();
      order.push(`refreshed:${added}`);
    });
    await login('self');
    order.push('login-returned');
    off();
    expect(order).toEqual(['refreshed:self', 'login-returned']);
  });
});

describe('401 与绑定的先后', () => {
  let navigated: string[];

  beforeEach(() => {
    navigated = [];
    configureSessionInterceptor({ navigate: (to) => navigated.push(to) });
    installSessionInterceptor();
  });

  afterEach(() => {
    uninstallSessionInterceptor();
    clearResponseHooks();
    configureSessionInterceptor({ navigate: undefined });
  });

  /** 发出一个请求并扣住它的 401，调用返回值才放行。 */
  async function heldUnauthorized(): Promise<() => Promise<void>> {
    let reply: () => void = () => undefined;
    const sent = new Promise<void>((markSent) => {
      const client = new ApiClient('', () => {
        markSent();
        return new Promise((resolve) => {
          reply = () => resolve(new Response('{}', { status: 401 }));
        });
      });
      void client.fetch('/api/devices');
    });
    await sent;
    return async () => {
      reply();
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
  }

  test('绑定换新之前发出的请求迟到的 401：新绑定留着，也不跳登录页', async () => {
    await login('self');
    const release = await heldUnauthorized();
    const other = await otherSecrets();
    await login('self', other.secrets);
    await release();
    expect(popNodeIds()).toEqual(['self']);
    expect(disk.record?.nodes.self?.pk).toBe(popKeyId(other.pair.publicKey));
    expect(navigated).toEqual([]);
  });

  test('绑定装上之后发出的请求 401：照常摘掉绑定并跳登录页', async () => {
    await login('self');
    const release = await heldUnauthorized();
    await release();
    expect(popNodeIds()).toEqual([]);
    expect(navigated).toHaveLength(1);
  });

  test('只看先后不看时钟：时钟停在同一刻，迟到的 401 仍然不算数', async () => {
    const clock = spyOn(performance, 'now').mockReturnValue(1);
    try {
      await login('self');
      const release = await heldUnauthorized();
      await login('self', (await otherSecrets()).secrets);
      await release();
      expect(popNodeIds()).toEqual(['self']);
    } finally {
      clock.mockRestore();
    }
  });

  test('绑定换新后重签重发的那次 401：按最后一次发送算，照常摘掉绑定', async () => {
    await login('self');
    const other = await otherSecrets();
    let sends = 0;
    const client = new ApiClient('', async () => {
      sends += 1;
      if (sends > 1) return new Response('{"code":"UNAUTHORIZED"}', { status: 401 });
      await login('self', other.secrets);
      return new Response('{"code":"POP_INVALID"}', { status: 401 });
    });
    await client.fetch('/api/devices');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sends).toBe(2);
    expect(popNodeIds()).toEqual([]);
    expect(navigated).toHaveLength(1);
  });

  test('从盘上恢复的绑定没有装上时刻：任何 401 都算数', async () => {
    // 独立的 node，保证本进程里没有给它记过装上时刻。
    const restored = 'd'.repeat(32);
    disk.record = {
      version: 2,
      keys: {
        [popKeyId(keyPair.publicKey)]: {
          privateKey: keyPair.privateKey,
          sessPk: keyPair.publicKey,
        },
      },
      nodes: { [restored]: { pk: popKeyId(keyPair.publicKey), expiresAt: Date.now() + 60_000 } },
    };
    await loadPopState();
    expect(popNodeIds()).toEqual([restored]);
    const client = new ApiClient(`/n/${restored}`, () =>
      Promise.resolve(new Response('{}', { status: 401 }))
    );
    await client.fetch('/api/devices');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(popNodeIds()).toEqual([]);
  });
});
