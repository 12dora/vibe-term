import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { ApiClient, clearResponseHooks } from '../client';
import {
  type AuthRequiredDetail,
  configureSessionInterceptor,
  installSessionInterceptor,
  nodeIdFromPath,
  noteSessionBound,
  onAuthRequired,
  uninstallSessionInterceptor,
} from './session-interceptor';

const NODE_B = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const NODE_C = '0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c';
const NODE_D = '0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d';
const HUB_NODE = 'ec42f364ec42f364ec42f364ec42f364';

function setup() {
  const events: AuthRequiredDetail[] = [];
  const navigated: string[] = [];
  const offEvent = onAuthRequired((detail) => events.push(detail));
  configureSessionInterceptor({
    navigate: (to) => navigated.push(to),
    currentLocation: () => '/devices/abc',
  });
  installSessionInterceptor();
  return { events, navigated, offEvent };
}

function clientReturning(res: () => Response, baseUrl = ''): ApiClient {
  return new ApiClient(baseUrl, () => Promise.resolve(res()));
}

// 钩子派发是 fire-and-forget 的（要 clone().json()），等一个微任务队列排空。
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  uninstallSessionInterceptor();
  clearResponseHooks();
  configureSessionInterceptor({ navigate: undefined, currentLocation: undefined });
});

describe('nodeIdFromPath', () => {
  test('无前缀路径为 self', () => {
    expect(nodeIdFromPath('/api/devices')).toBe('self');
    expect(nodeIdFromPath('/n')).toBe('self');
  });

  test('`/n/:id` 前缀取出规范 nodeId', () => {
    expect(nodeIdFromPath(`/n/${NODE_B}/api/devices`)).toBe(NODE_B);
    expect(nodeIdFromPath(`/n/${NODE_C}/api/x?q=1`)).toBe(NODE_C);
    expect(nodeIdFromPath(`/n/${NODE_C}`)).toBe(NODE_C);
  });

  test('不是规范 node id 的前缀按 self 处理', () => {
    expect(nodeIdFromPath('/n/node b/api/x')).toBe('self');
    expect(nodeIdFromPath('/n/../api/x')).toBe('self');
  });
});

describe('session interceptor', () => {
  test('全局 401 派发 global 事件并跳登录页带 next', async () => {
    const { events, navigated } = setup();
    const client = clientReturning(() => new Response('{}', { status: 401 }));
    await client.fetch('/api/devices');
    await flush();

    expect(events).toEqual([{ nodeId: 'self', scope: 'global', path: '/api/devices' }]);
    expect(navigated).toEqual(['/login?next=%2Fdevices%2Fabc']);
  });

  test('登录仪式自身的 401 既不派发也不跳转', async () => {
    const { events, navigated } = setup();
    for (const path of [
      '/api/auth/login',
      '/api/auth/challenge',
      '/api/auth/passkey/login/options',
    ]) {
      const client = clientReturning(
        () => new Response(JSON.stringify({ code: 'PASSKEY_REQUIRED' }), { status: 401 })
      );
      await client.fetch(path);
    }
    await flush();

    expect(events).toEqual([]);
    expect(navigated).toEqual([]);
  });

  test('经入口转发的登录仪式 401 同样不派发：那台 node 原有的会话不受影响', async () => {
    const { events, navigated } = setup();
    for (const [path, code] of [
      ['/api/auth/login', 'TOTP_INVALID'],
      ['/api/auth/login', 'NODE_LOGIN_REQUIRED'],
      ['/api/auth/challenge', 'UNKNOWN_USER'],
      ['/api/auth/passkey/login/options', 'NO_PASSKEY_FOR_ORIGIN'],
    ]) {
      const client = clientReturning(
        () => new Response(JSON.stringify({ code }), { status: 401 }),
        `/n/${NODE_B}`
      );
      await client.fetch(path);
    }
    await flush();

    expect(events).toEqual([]);
    expect(navigated).toEqual([]);
  });

  test('重新登录之前发出、之后才回来的 401 不算数；别的 node 不受影响', async () => {
    const { events, navigated } = setup();
    const replies: (() => void)[] = [];
    const client = new ApiClient(
      '',
      () =>
        new Promise((resolve) => {
          replies.push(() => resolve(new Response('{}', { status: 401 })));
        })
    );
    const late = ['/api/devices', `/n/${NODE_B}/api/devices`, `/n/${NODE_C}/api/devices`].map(
      (path) => client.fetch(path)
    );
    await flush();
    noteSessionBound('self');
    noteSessionBound(NODE_B);
    for (const reply of replies) reply();
    await Promise.all(late);
    await flush();

    expect(events).toEqual([{ nodeId: NODE_C, scope: 'node', path: `/n/${NODE_C}/api/devices` }]);
    expect(navigated).toEqual([]);
  });

  test('重新登录之后才发出的 401 照常处理', async () => {
    const { events, navigated } = setup();
    noteSessionBound('self');
    noteSessionBound(NODE_B);
    const client = clientReturning(() => new Response('{}', { status: 401 }));
    await client.fetch('/api/devices');
    await client.fetch(`/n/${NODE_B}/api/devices`);
    await flush();

    expect(events.map((event) => event.nodeId)).toEqual(['self', NODE_B]);
    expect(navigated).toHaveLength(1);
  });

  test('本机代访上级中继被拒（RELAY_* 码）的 401 既不派发也不跳转', async () => {
    const { events, navigated } = setup();
    const client = clientReturning(
      () => new Response(JSON.stringify({ code: 'RELAY_BAD_PROOF' }), { status: 401 })
    );
    await client.fetch('/api/mesh/relay/enroll');
    await flush();

    expect(events).toEqual([]);
    expect(navigated).toEqual([]);
  });

  test('仪式之外的 auth 端点 401 仍然跳登录页', async () => {
    const { navigated } = setup();
    const client = clientReturning(() => new Response('{}', { status: 401 }));
    await client.fetch('/api/auth/passkeys');
    await flush();

    expect(navigated).toEqual(['/login?next=%2Fdevices%2Fabc']);
  });

  test('NODE_LOGIN_REQUIRED 只派发 node 事件，不跳转', async () => {
    const { events, navigated } = setup();
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: NODE_B }), {
          status: 401,
        })
    );
    await client.fetch(`/n/${NODE_B}/api/devices`);
    await flush();

    expect(events).toEqual([{ nodeId: NODE_B, scope: 'node', path: `/n/${NODE_B}/api/devices` }]);
    expect(navigated).toEqual([]);
  });

  test('body 里的外来 nodeId（入口自己）被忽略，事件记在路径上的 node', async () => {
    const { events, navigated } = setup();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: HUB_NODE }), {
          status: 401,
        })
    );
    await client.fetch(`/n/${NODE_D}/api/devices`);
    await flush();

    expect(events).toEqual([{ nodeId: NODE_D, scope: 'node', path: `/n/${NODE_D}/api/devices` }]);
    expect(navigated).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // 直连协商（`/api/mesh/connection`、`/api/rtc/authorize`）的 401 与别的转发 401 同一套语义：
  // 入口转发会把自己的 nodeId 盖在一条如假包换的「会话过期」401 上，光看 nodeId 分不出
  // 「这条入口给不出直连」和「会话真的没了」，拦截器不做这个区分（前者由 fe 的负缓存记账）。
  test('直连协商 401 照旧按路径 node 派事件', async () => {
    const { events, navigated } = setup();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: HUB_NODE }), {
          status: 401,
        })
    );
    await client.fetch(`/n/${NODE_D}/api/rtc/authorize`);
    await flush();

    expect(events).toEqual([
      { nodeId: NODE_D, scope: 'node', path: `/n/${NODE_D}/api/rtc/authorize` },
    ]);
    expect(navigated).toEqual([]);
    warn.mockRestore();
  });

  test('直连协商 401 的 body 就是目标 node 自己时照旧派事件', async () => {
    const { events } = setup();
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: NODE_D }), {
          status: 401,
        })
    );
    await client.fetch(`/n/${NODE_D}/api/rtc/authorize?cid=abc`);
    await flush();

    expect(events).toEqual([
      { nodeId: NODE_D, scope: 'node', path: `/n/${NODE_D}/api/rtc/authorize` },
    ]);
  });

  test('node runtime 的 baseUrl 路径同样以路径 node 为准', async () => {
    const { events } = setup();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: HUB_NODE }), {
          status: 401,
        }),
      `/n/${NODE_C}`
    );
    await client.fetch('/api/devices');
    await flush();

    expect(events).toEqual([{ nodeId: NODE_C, scope: 'node', path: `/n/${NODE_C}/api/devices` }]);
    warn.mockRestore();
  });

  test('非 node 路径的 NODE_LOGIN_REQUIRED 仍按 body 的 nodeId 归属', async () => {
    const { events, navigated } = setup();
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: NODE_B }), {
          status: 401,
        })
    );
    await client.fetch('/api/system/upgrade/nodes');
    await flush();

    expect(events).toEqual([{ nodeId: NODE_B, scope: 'node', path: '/api/system/upgrade/nodes' }]);
    expect(navigated).toEqual([]);
  });

  test('转发路径上无 code 的 401 也按 node 处理，不跳转', async () => {
    const { events, navigated } = setup();
    const client = clientReturning(() => new Response('nope', { status: 401 }));
    await client.fetch(`/n/${NODE_C}/api/devices`);
    await flush();

    expect(events).toEqual([{ nodeId: NODE_C, scope: 'node', path: `/n/${NODE_C}/api/devices` }]);
    expect(navigated).toEqual([]);
  });

  test('node runtime 的相对路径 + baseUrl 前缀：401 归该 node，不把整页踢去登录页', async () => {
    const { events, navigated } = setup();
    // 每 node runtime 都是 `new ApiClient('/n/<id>')` 再 fetch('/api/devices')。
    const client = clientReturning(() => new Response('nope', { status: 401 }), `/n/${NODE_C}`);
    await client.fetch('/api/devices');
    await flush();

    expect(events).toEqual([{ nodeId: NODE_C, scope: 'node', path: `/n/${NODE_C}/api/devices` }]);
    expect(navigated).toEqual([]);
  });

  test('非 401 不派发也不跳转', async () => {
    const { events, navigated } = setup();
    const client = clientReturning(() => new Response('{}', { status: 200 }));
    await client.fetch('/api/devices');
    await flush();

    expect(events).toEqual([]);
    expect(navigated).toEqual([]);
  });

  test('钩子读 body 用 clone，调用方仍能读到原始 body', async () => {
    setup();
    const client = clientReturning(
      () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: NODE_B }), {
          status: 401,
        })
    );
    const res = await client.fetch(`/n/${NODE_B}/api/devices`);
    const payload = (await res.json()) as { code: string };
    expect(payload.code).toBe('NODE_LOGIN_REQUIRED');
    await flush();
  });

  test('next 已在登录页时不再叠加 next 参数', async () => {
    const { navigated } = setup();
    configureSessionInterceptor({ currentLocation: () => '/login?next=%2Fx' });
    const client = clientReturning(() => new Response('{}', { status: 401 }));
    await client.fetch('/api/devices');
    await flush();
    expect(navigated).toEqual(['/login']);
  });

  test('未安装拦截器时 fetch 不受影响', async () => {
    clearResponseHooks();
    const client = clientReturning(() => new Response('{}', { status: 401 }));
    const res = await client.fetch('/api/devices');
    expect(res.status).toBe(401);
  });
});
