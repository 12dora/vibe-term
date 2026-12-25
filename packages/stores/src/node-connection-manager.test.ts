import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { nodeWsUrl, setRequestPopProvider } from '@vibeterm/api-client';
import { onAuthRequired } from '@vibeterm/api-client/auth/session-interceptor';
import { WS_CLOSE_LOGIN_REQUIRED } from '@vibeterm/shared';
import {
  type GatewayConnection,
  type WebSocketLike,
  createGatewayConnection,
} from '@vibeterm/ws-client';
import type { AppRuntime } from './app-runtime';
import {
  NodeConnectionManager,
  createDefaultNodeConnection,
  nodeStoragePrefix,
} from './node-connection-manager';
import {
  GIVE_UP_RECONNECT_MS,
  type NodeReloginResult,
  type NodeSessionProbe,
} from './node-session-guard';
import { installWindowStorage } from './test-utils';

installWindowStorage();

const NODE_A = '0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a';
const NODE_B = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';

interface FakeClock {
  schedule: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
  advance: (ms: number) => void;
  pending: () => number;
}

function createFakeClock(): FakeClock {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    schedule(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    cancel(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    pending() {
      return timers.size;
    },
  };
}

// 不建真实 socket：ws-client 的构造函数不发起连接，socketFactory 也不会被调用。
function makeConnection(): GatewayConnection {
  return createGatewayConnection({
    wsUrl: 'ws://localhost/ws',
    socketFactory: () => {
      throw new Error('should not connect in tests');
    },
  });
}

function createManager(clock: FakeClock, extra: Record<string, unknown> = {}) {
  return new NodeConnectionManager({
    graceMs: 30_000,
    createConnection: () => makeConnection(),
    setTimeoutFn: clock.schedule,
    clearTimeoutFn: clock.cancel,
    ...extra,
  });
}

let clock: FakeClock;

beforeEach(() => {
  clock = createFakeClock();
});

describe('nodeStoragePrefix', () => {
  test('self 沿用旧 key，其余按 node 隔离', () => {
    expect(nodeStoragePrefix('self')).toBe('');
    expect(nodeStoragePrefix('')).toBe('');
    expect(nodeStoragePrefix(NODE_A)).toBe(`n:${NODE_A}:`);
  });
});

describe('全局 i18n 语言控制', () => {
  test('只有 self 的 runtime 允许把站点语言写进全局 i18next', () => {
    const manager = createManager(clock);
    expect(manager.get('self').runtime.controlsBrowserPrefs).toBe(true);
    expect(manager.get(NODE_A).runtime.controlsBrowserPrefs).toBe(false);
  });
});

describe('NodeConnectionManager.get', () => {
  test('同一 nodeId 复用同一份运行时', () => {
    const manager = createManager(clock);
    expect(manager.get('self')).toBe(manager.get('self'));
    expect(manager.get(NODE_A)).toBe(manager.get(NODE_A));
    manager.disposeAll();
  });

  test('空 / undefined nodeId 归一为 self', () => {
    const manager = createManager(clock);
    expect(manager.get('')).toBe(manager.get('self'));
    expect(manager.list()).toHaveLength(1);
    manager.disposeAll();
  });

  test('不同 node 之间连接、ApiClient、store 与 storage 前缀相互隔离', () => {
    const manager = createManager(clock);
    const a = manager.acquire(NODE_A);
    const b = manager.acquire(NODE_B);

    expect(a.runtime).not.toBe(b.runtime);
    expect(a.connection).not.toBe(b.connection);
    expect(a.apiClient.baseUrl).toBe(`/n/${NODE_A}`);
    expect(b.apiClient.baseUrl).toBe(`/n/${NODE_B}`);
    expect(a.runtime.storagePrefix).toBe(`n:${NODE_A}:`);
    expect(b.runtime.storagePrefix).toBe(`n:${NODE_B}:`);
    expect(a.runtime.stores.tmux).not.toBe(b.runtime.stores.tmux);
    expect(a.runtime.stores.agent).not.toBe(b.runtime.stores.agent);
    // UI 偏好是宿主级的，所有 node 共用一份（key 仍为 vibeterm-ui）
    expect(a.runtime.stores.ui).toBe(b.runtime.stores.ui);
    manager.disposeAll();
  });

  test('self 的 ApiClient 与 storage key 与单 node 时逐字节一致', () => {
    const manager = createManager(clock);
    const self = manager.get('self');
    expect(self.apiClient.baseUrl).toBe('');
    expect(self.apiClient.url('/api/devices')).toBe('/api/devices');
    expect(self.runtime.storagePrefix).toBe('');
    manager.disposeAll();
  });

  test('host.appPath 给包内构造的应用内路径加 node 前缀', () => {
    const manager = createManager(clock);
    const self = manager.get('self');
    const a = manager.get(NODE_A);
    expect(self.runtime.host.appPath?.('/devices/d1') ?? '/devices/d1').toBe('/devices/d1');
    expect(a.runtime.host.appPath?.('/devices/d1')).toBe(`/n/${NODE_A}/devices/d1`);
    manager.disposeAll();
  });

  test('默认 WS 地址按 node 解析', () => {
    expect(nodeWsUrl('self', { protocol: 'https:', host: 'h' })).toBe('wss://h/ws');
    expect(nodeWsUrl(NODE_A, { protocol: 'https:', host: 'h' })).toBe(`wss://h/n/${NODE_A}/ws`);
  });
});

describe('createDefaultNodeConnection 的 client nonce（F3-5）', () => {
  // 这里要真的 connect() 才看得到 socket URL，而 client.connect() 会挂 visibilitychange；
  // 别的测试文件留下的 document 桩没有 addEventListener，本 describe 期间自备一份完整的。
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

  beforeAll(() => {
    Object.defineProperty(globalThis, 'document', {
      value: {
        visibilityState: 'visible',
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    });
  });

  afterAll(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });

  function fakeSocket(): WebSocketLike {
    return {
      readyState: 0,
      binaryType: 'arraybuffer',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {},
      close() {},
    };
  }

  /** URL 上的 `?cid=`；没有就是 null（那样 node 在多标签下答不出 connectionId）。 */
  function cidOf(url: string): string | null {
    return /[?&]cid=([^&]+)/.exec(url)?.[1] ?? null;
  }

  function connectCapturing(nodeId: string): { urls: string[]; connection: GatewayConnection } {
    const urls: string[] = [];
    const connection = createDefaultNodeConnection(
      nodeId,
      () => {},
      (url) => {
        urls.push(url);
        return fakeSocket();
      }
    );
    return { urls, connection };
  }

  test('WS URL 带 `?cid=`，重连换新 nonce', () => {
    const { urls, connection } = connectCapturing(NODE_A);
    connection.client.connect();
    connection.client.reconnect();

    expect(urls.length).toBe(2);
    for (const url of urls) {
      expect(url).toContain(`/n/${NODE_A}/ws?cid=`);
      expect(cidOf(url)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    }
    // 一条 WS 一个 nonce：重连是另一条 WS，服务端会另发一个 connectionId
    expect(cidOf(urls[0] as string)).not.toBe(cidOf(urls[1] as string));
    connection.dispose();
  });

  test('不同 node 的连接 nonce 互不相同', () => {
    const a = connectCapturing(NODE_A);
    const b = connectCapturing(NODE_B);
    a.connection.client.connect();
    b.connection.client.connect();

    expect(cidOf(a.urls[0] as string)).not.toBe(cidOf(b.urls[0] as string));
    a.connection.dispose();
    b.connection.dispose();
  });

  // 侧栏的文件分节缺省展开，每台在线的远端 node 都会挂一份运行时；如果建 runtime 就等于
  // 建 socket，手机上挂几台 node 就是几次 TCP+TLS+Upgrade。socket 必须等到真的用它
  // （路由进去 → WatchEventsInit 的 ensureSocketConnected，或订阅它的某台设备）才开。
  test('建 runtime 不建 socket：没人 connect() 就不该有 WS 握手', () => {
    const urls: string[] = [];
    const manager = new NodeConnectionManager({
      createConnection: (nodeId, onClose) =>
        createDefaultNodeConnection(nodeId, onClose, (url) => {
          urls.push(url);
          return fakeSocket();
        }),
      createApiClient: () => ({}) as never,
      createRuntime: () => ({ dispose: () => {} }) as unknown as AppRuntime,
      setTimeoutFn: () => 0,
      clearTimeoutFn: () => {},
    });

    manager.acquire(NODE_A);
    expect(urls).toEqual([]);

    manager.get(NODE_A).connection.client.connect();
    expect(urls.length).toBe(1);
    manager.disposeAll();
  });
});

describe('NodeConnectionManager acquire / release / 宽限期', () => {
  test('release 归零后宽限期结束才 dispose', () => {
    const disposeRuntime = mock(() => {});
    const disposeConnection = mock(() => {});
    const manager = createManager(clock, {
      createConnection: () => {
        const connection = makeConnection();
        return { ...connection, dispose: disposeConnection };
      },
      createRuntime: () => ({ dispose: disposeRuntime }) as never,
    });

    manager.acquire(NODE_A);
    manager.release(NODE_A);
    expect(manager.has(NODE_A)).toBe(true);

    clock.advance(29_000);
    expect(manager.has(NODE_A)).toBe(true);
    expect(disposeRuntime).not.toHaveBeenCalled();

    clock.advance(2_000);
    expect(manager.has(NODE_A)).toBe(false);
    expect(disposeRuntime).toHaveBeenCalledTimes(1);
    expect(disposeConnection).toHaveBeenCalledTimes(1);
  });

  test('引用计数未归零不释放', () => {
    const manager = createManager(clock);
    manager.acquire(NODE_A);
    manager.acquire(NODE_A);
    expect(manager.refCount(NODE_A)).toBe(2);

    manager.release(NODE_A);
    clock.advance(60_000);
    expect(manager.has(NODE_A)).toBe(true);
    expect(manager.refCount(NODE_A)).toBe(1);

    manager.release(NODE_A);
    clock.advance(60_000);
    expect(manager.has(NODE_A)).toBe(false);
  });

  test('宽限期内重新 acquire 复用同一运行时并取消释放', () => {
    const manager = createManager(clock);
    const first = manager.acquire(NODE_A);
    manager.release(NODE_A);
    clock.advance(10_000);

    const second = manager.acquire(NODE_A);
    expect(second).toBe(first);

    clock.advance(60_000);
    expect(manager.has(NODE_A)).toBe(true);
    expect(manager.refCount(NODE_A)).toBe(1);
    manager.disposeAll();
  });

  test('只 get 未 acquire 的运行时在宽限期后自动回收', () => {
    const manager = createManager(clock);
    manager.get(NODE_A);
    expect(clock.pending()).toBe(1);
    clock.advance(31_000);
    expect(manager.has(NODE_A)).toBe(false);
  });

  test('list 返回全部在册 node，disposeAll 清空', () => {
    const manager = createManager(clock);
    manager.acquire('self');
    manager.acquire(NODE_A);
    expect(
      manager
        .list()
        .map((e) => e.nodeId)
        .sort()
    ).toEqual([NODE_A, 'self']);
    manager.disposeAll();
    expect(manager.list()).toHaveLength(0);
  });

  test('引用计数 > 0 时 dispose 不生效', () => {
    const manager = createManager(clock);
    manager.acquire(NODE_A);
    manager.dispose(NODE_A);
    expect(manager.has(NODE_A)).toBe(true);
    manager.disposeAll();
  });
});

describe('WS 4401（会话失效）', () => {
  function harness() {
    const closed: string[] = [];
    const unauthorized: [string, string | undefined][] = [];
    const onCloseByNode = new Map<string, (code: number, reason?: string) => void>();
    const manager = new NodeConnectionManager({
      graceMs: 30_000,
      setTimeoutFn: clock.schedule,
      clearTimeoutFn: clock.cancel,
      onUnauthorized: (nodeId, reason) => unauthorized.push([nodeId, reason]),
      // 自建工厂**必须**拿到关闭码回调：manager 主动递给它，工厂没有忘记的余地。
      createConnection: (nodeId, onClose) => {
        onCloseByNode.set(nodeId, onClose);
        const connection = makeConnection();
        return {
          ...connection,
          client: { disconnect: () => closed.push(nodeId) } as never,
          dispose: () => undefined,
        };
      },
    });
    /** 模拟底层 socket 关闭：走工厂拿到的那个回调，而不是手动 notifyClose。 */
    const socketClose = (nodeId: string, code: number, reason?: string) => {
      const onClose = onCloseByNode.get(nodeId);
      if (!onClose) throw new Error(`no onClose handed to the factory for ${nodeId}`);
      onClose(code, reason);
    };
    return { manager, closed, unauthorized, socketClose };
  }

  test('4401 停连接并按 node 派发一次鉴权事件（关闭码来自工厂拿到的回调）', () => {
    const { manager, closed, unauthorized, socketClose } = harness();
    manager.acquire(NODE_A);
    socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED, 'POP_REQUIRED');
    expect(closed).toEqual([NODE_A]);
    expect(unauthorized).toEqual([[NODE_A, 'POP_REQUIRED']]);
    manager.disposeAll();
  });

  test('self 的 4401 同样走这条路径', () => {
    const { manager, unauthorized, socketClose } = harness();
    manager.acquire('self');
    socketClose('self', WS_CLOSE_LOGIN_REQUIRED);
    expect(unauthorized).toEqual([['self', undefined]]);
    manager.disposeAll();
  });

  test('其它关闭码不做任何事（正常重连交给 ws-client）', () => {
    const { manager, closed, unauthorized, socketClose } = harness();
    manager.acquire(NODE_A);
    socketClose(NODE_A, 1006);
    socketClose(NODE_A, 1000);
    expect(closed).toEqual([]);
    expect(unauthorized).toEqual([]);
    manager.disposeAll();
  });
});

describe('WS 4401 的会话恢复', () => {
  interface ProbeHarness {
    manager: NodeConnectionManager;
    connects: string[];
    disconnects: string[];
    loginRequired: string[];
    loggedOut: string[];
    socketClose: (nodeId: string, code: number, reason?: string) => void;
    stop: () => void;
  }

  function probeHarness(options: {
    probe: (nodeId: string) => Promise<NodeSessionProbe>;
    relogin?: (nodeId: string) => Promise<NodeReloginResult>;
  }): ProbeHarness {
    const connects: string[] = [];
    const disconnects: string[] = [];
    const loginRequired: string[] = [];
    const loggedOut: string[] = [];
    const onCloseByNode = new Map<string, (code: number, reason?: string) => void>();
    const stop = onAuthRequired((detail) => {
      if (detail.scope === 'node') loginRequired.push(detail.nodeId);
    });
    const manager = new NodeConnectionManager({
      graceMs: 30_000,
      setTimeoutFn: clock.schedule,
      clearTimeoutFn: clock.cancel,
      probeNodeSession: options.probe,
      markNodeLoggedOut: (nodeId) => loggedOut.push(nodeId),
      ...(options.relogin ? { reloginNode: options.relogin } : {}),
      createConnection: (nodeId, onClose) => {
        onCloseByNode.set(nodeId, onClose);
        const connection = makeConnection();
        return {
          ...connection,
          client: {
            disconnect: () => disconnects.push(nodeId),
            connect: () => connects.push(nodeId),
          } as never,
          dispose: () => undefined,
        };
      },
    });
    return {
      manager,
      connects,
      disconnects,
      loginRequired,
      loggedOut,
      socketClose: (nodeId, code, reason) => onCloseByNode.get(nodeId)?.(code, reason),
      stop,
    };
  }

  /** 探测是异步的：让微任务队列跑干净再看结论。 */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  describe('4401 的 PoP 分类', () => {
    afterEach(() => setRequestPopProvider(null));

    for (const [reason, canSign, expected] of [
      ['POP_REQUIRED', false, 'relogin'],
      ['POP_INVALID', false, 'relogin'],
      ['POP_REQUIRED', true, 'probe'],
      [undefined, false, 'probe'],
      ['SESSION_EXPIRED', false, 'probe'],
    ] as const) {
      test(`远端 ${reason}，canSign=${canSign} → ${expected}`, async () => {
        setRequestPopProvider({
          sign: () => null,
          canSign: (url) => !url.includes(`/n/${NODE_A}/`) || canSign,
        });
        const calls: string[] = [];
        const h = probeHarness({
          probe: () => {
            calls.push('probe');
            return Promise.resolve('ok');
          },
          relogin: () => {
            calls.push('relogin');
            return Promise.resolve('recovered');
          },
        });
        try {
          h.manager.acquire(NODE_A);
          h.socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED, reason);
          await settle();
          expect(calls).toEqual([expected]);
        } finally {
          h.manager.disposeAll();
          h.stop();
        }
      });
    }

    test('self 无法签名的 POP_REQUIRED 仍走全局登录', () => {
      setRequestPopProvider({ sign: () => null, canSign: () => false });
      const scopes: string[] = [];
      const unsubscribe = onAuthRequired(({ scope }) => scopes.push(scope));
      const h = probeHarness({ probe: () => Promise.resolve('ok') });
      try {
        h.manager.acquire('self');
        h.socketClose('self', WS_CLOSE_LOGIN_REQUIRED, 'POP_REQUIRED');
        expect(scopes).toEqual(['global']);
      } finally {
        unsubscribe();
        h.manager.disposeAll();
        h.stop();
      }
    });
  });

  test('探测成功：停连接后按退避重连，不派发「登录此节点」', async () => {
    const h = probeHarness({ probe: () => Promise.resolve('ok') });
    h.manager.acquire(NODE_A);
    h.socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED);
    await settle();
    expect(h.disconnects).toEqual([NODE_A]);
    expect(h.loginRequired).toEqual([]);
    clock.advance(1_000);
    expect(h.connects).toEqual([NODE_A]);
    h.manager.disposeAll();
    h.stop();
  });

  test('探测判定要重新登录且重登失败：标未登录 + 派事件 + 慢速重连', async () => {
    const h = probeHarness({
      probe: () => Promise.resolve('login-required'),
      relogin: () => Promise.resolve('failed'),
    });
    h.manager.acquire(NODE_A);
    h.socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED);
    await settle();
    expect(h.loginRequired).toEqual([NODE_A]);
    // 重登失败才有「会话确实不能用了」的证据：界面这时才该给出登录入口。
    expect(h.loggedOut).toEqual([NODE_A]);
    clock.advance(60_000);
    expect(h.connects).toEqual([]);
    // 判定之后仍留一条 10 分钟一次的慢速重连，不是死胡同。
    clock.advance(GIVE_UP_RECONNECT_MS);
    expect(h.connects).toEqual([NODE_A]);
    h.manager.disposeAll();
    h.stop();
  });

  test('resumeSessionRecovery（页面恢复）立刻重试判定过的 node', async () => {
    const h = probeHarness({
      probe: () => Promise.resolve('login-required'),
      relogin: () => Promise.resolve('failed'),
    });
    h.manager.acquire(NODE_A);
    h.socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED);
    await settle();
    expect(h.connects).toEqual([]);
    h.manager.resumeSessionRecovery();
    expect(h.connects).toEqual([NODE_A]);
    h.manager.disposeAll();
    h.stop();
  });

  test('重登成功：重连而不是把该 node 判成未登录', async () => {
    const h = probeHarness({
      probe: () => Promise.resolve('login-required'),
      relogin: () => Promise.resolve('recovered'),
    });
    h.manager.acquire(NODE_A);
    h.socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED);
    await settle();
    expect(h.loginRequired).toEqual([]);
    clock.advance(1_000);
    expect(h.connects).toEqual([NODE_A]);
    h.manager.disposeAll();
    h.stop();
  });

  test('运行时被回收后不再重连', async () => {
    const h = probeHarness({ probe: () => Promise.resolve('ok') });
    h.manager.acquire(NODE_A);
    h.socketClose(NODE_A, WS_CLOSE_LOGIN_REQUIRED);
    await settle();
    h.manager.release(NODE_A);
    h.manager.dispose(NODE_A);
    clock.advance(60_000);
    expect(h.connects).toEqual([]);
    h.stop();
  });
});

describe('onDispose', () => {
  test('runtime 真正被回收时才回调（宿主据此释放 QueryClient）', () => {
    const disposed: string[] = [];
    const manager = createManager(clock, { onDispose: (nodeId: string) => disposed.push(nodeId) });
    manager.acquire(NODE_A);
    manager.release(NODE_A);
    clock.advance(29_000);
    expect(disposed).toEqual([]);
    clock.advance(2_000);
    expect(disposed).toEqual([NODE_A]);
  });
});
