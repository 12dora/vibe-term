// bun test 无 DOM，react-dom 跑不了 effect：这里用一个按调用顺序存槽位的最小钩子宿主直接执行钩子体，
// effect 依赖比较与 React 相同（Object.is），因此能测出「依赖数组漏了某个响应式值」这类问题。

import { afterEach, describe, expect, mock, test } from 'bun:test';
import * as StoresReactRuntime from '@vibeterm/stores/react';
import {
  type GatewayHistoryCursor,
  type GatewayPaneHistoryPage,
  type GatewayPaneScreenSnapshot,
  type GatewayTransportCommand,
  type PaneSink,
  PaneSinkRegistry,
  createSharedGatewayTransport,
} from '@vibeterm/ws-client';
import type { CompatibleTerminalLike } from 'ghostty-terminal';
import * as ReactRuntime from 'react';
import type { HistoryPageOutcome, TerminalSurface } from '../TerminalSurface';
import type { TerminalRenderTarget } from '../terminal-snapshot';

type Deps = readonly unknown[] | undefined;

function depsChanged(previous: Deps, next: Deps): boolean {
  if (!previous || !next || previous.length !== next.length) return true;
  return next.some((value, index) => !Object.is(value, previous[index]));
}

class HookHost {
  private slots: unknown[] = [];
  private index = 0;
  private effects: Array<() => void> = [];

  render<T>(body: () => T): T {
    this.index = 0;
    activeHost = this;
    try {
      return body();
    } finally {
      activeHost = null;
      const effects = this.effects;
      this.effects = [];
      for (const effect of effects) effect();
    }
  }

  unmount(): void {
    for (const slot of this.slots) {
      const cleanup = (slot as { cleanup?: (() => void) | undefined } | undefined)?.cleanup;
      if (typeof cleanup === 'function') cleanup();
    }
    this.slots = [];
  }

  slot<T>(init: () => T): T {
    const index = this.index;
    this.index += 1;
    if (this.slots.length <= index) this.slots.push(init());
    return this.slots[index] as T;
  }

  memo<T>(factory: () => T, deps: Deps): T {
    const slot = this.slot(() => ({ deps: undefined as Deps, value: undefined as T, init: false }));
    if (!slot.init || depsChanged(slot.deps, deps)) {
      slot.value = factory();
      slot.deps = deps;
      slot.init = true;
    }
    return slot.value;
  }

  effect(effect: () => (() => void) | undefined, deps: Deps): void {
    const slot = this.slot(() => ({
      deps: undefined as Deps,
      cleanup: undefined as (() => void) | undefined,
      init: false,
    }));
    if (slot.init && !depsChanged(slot.deps, deps)) return;
    slot.init = true;
    slot.deps = deps;
    this.effects.push(() => {
      if (typeof slot.cleanup === 'function') slot.cleanup();
      slot.cleanup = effect();
    });
  }
}

let activeHost: HookHost | null = null;
const realReact = { ...ReactRuntime };

mock.module('react', () => {
  const overrides = {
    useRef: <T>(initial: T) =>
      activeHost ? activeHost.slot(() => ({ current: initial })) : realReact.useRef(initial),
    useMemo: <T>(factory: () => T, deps: Deps) =>
      activeHost
        ? activeHost.memo(factory, deps)
        : realReact.useMemo(factory, deps as ReactRuntime.DependencyList),
    useCallback: <T>(callback: T, deps: Deps) =>
      activeHost
        ? activeHost.memo(() => callback, deps)
        : realReact.useCallback(callback as never, deps as never),
    useEffect: (effect: () => (() => void) | undefined, deps?: Deps) =>
      activeHost ? activeHost.effect(effect, deps) : realReact.useEffect(effect, deps as never),
    useSyncExternalStore: <T>(
      subscribe: (onChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T
    ) =>
      activeHost
        ? getSnapshot()
        : realReact.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot),
  };
  const merged = {
    ...(ReactRuntime as unknown as { default?: object }).default,
    ...ReactRuntime,
    ...overrides,
  };
  return { ...merged, default: merged };
});

interface FakeRuntime {
  transport: ReturnType<typeof createSharedGatewayTransport>;
  paneSinks: PaneSinkRegistry;
}

interface FakeTmuxState {
  mountPane: (deviceId: string, paneId: string) => () => void;
  requestPaneScreen: (deviceId: string, paneId: string) => void;
  fetchPaneHistory: (deviceId: string, paneId: string, cursor: GatewayHistoryCursor | null) => void;
}

let fakeRuntime: FakeRuntime | null = null;
let fakeTmuxState: FakeTmuxState | null = null;
const realStoresReact = { ...StoresReactRuntime };

mock.module('@vibeterm/stores/react', () => ({
  ...realStoresReact,
  useRuntime: () => fakeRuntime ?? realStoresReact.useRuntime(),
  useTmuxStore: <T>(selector: (state: FakeTmuxState) => T) =>
    fakeTmuxState ? selector(fakeTmuxState) : realStoresReact.useTmuxStore(selector as never),
}));

const { usePaneSinkRegistration } = await import('./usePaneSinkRegistration');

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

afterEach(() => {
  fakeRuntime = null;
  fakeTmuxState = null;
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

const PANE_EPOCH = new Uint8Array(16).fill(1);
const HISTORY_EPOCH = new Uint8Array(16).fill(2);
const CURSOR: GatewayHistoryCursor = {
  paneEpoch: PANE_EPOCH,
  historyEpoch: HISTORY_EPOCH,
  beforeLine: 100,
};

interface FakeSurface {
  writes: string[];
  outcome: HistoryPageOutcome;
  pendingHistory: boolean;
  deferredHistory: boolean;
  altScreen: boolean;
  rewrites: number;
}

function setup() {
  const idles: Array<() => void> = [];
  Object.defineProperty(globalThis, 'window', {
    value: {
      requestIdleCallback: (handler: () => void) => idles.push(handler),
      cancelIdleCallback: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
    configurable: true,
  });
  const historyRequests: Array<GatewayHistoryCursor | null> = [];
  const transport = createSharedGatewayTransport({
    initialState: 'READY',
    stateFeedMode: 'pending',
    onCommand: (_command: GatewayTransportCommand) => true,
  });
  const paneSinks = new PaneSinkRegistry({
    outputCoalescer: { schedule: (flush: () => void) => flush() },
  });
  fakeRuntime = { transport, paneSinks };
  fakeTmuxState = {
    mountPane: () => () => {},
    requestPaneScreen: () => {},
    fetchPaneHistory: (_deviceId, _paneId, cursor) => {
      historyRequests.push(cursor);
    },
  };
  const state: FakeSurface = {
    writes: [],
    outcome: { accepted: true, stale: false, rewritten: false },
    pendingHistory: false,
    deferredHistory: false,
    altScreen: false,
    rewrites: 0,
  };
  const surface = {
    write: (frame: { data: Uint8Array }) => {
      state.writes.push(new TextDecoder().decode(frame.data));
    },
    replace: () => {},
    rebase: () => {},
    applyHistoryPage: () => state.outcome,
    hasPendingHistory: () => state.pendingHistory,
    hasDeferredHistory: () => state.deferredHistory,
    flushPendingHistory: () => {
      if (!state.deferredHistory || state.altScreen) return false;
      state.deferredHistory = false;
      state.rewrites += 1;
      state.writes.push('<rewrite>');
      return true;
    },
    getNextHistoryCursor: () => (state.deferredHistory ? null : CURSOR),
    isAlternateScreen: () => state.altScreen,
  };
  const surfaceRef = {
    current: surface as unknown as TerminalSurface<TerminalRenderTarget>,
  };
  const instance = {
    viewportDistanceFromBottom: () => 0,
  } as unknown as CompatibleTerminalLike;
  const host = new HookHost();
  const render = () =>
    host.render(() =>
      usePaneSinkRegistration({ deviceId: 'dev', paneId: '%1', instance, surfaceRef })
    );
  const runIdle = () => {
    for (const handler of idles.splice(0)) handler();
  };
  const sinks: PaneSink[] = [];
  const register = paneSinks.registerPaneSink.bind(paneSinks);
  paneSinks.registerPaneSink = (deviceId, paneId, sink) => {
    sinks.push(sink);
    return register(deviceId, paneId, sink);
  };
  return { transport, paneSinks, sinks, historyRequests, state, host, render, runIdle };
}

describe('usePaneSinkRegistration', () => {
  test('终端先于协商完成挂载：cursorHistory 翻转后的重渲染建起回填并发出第一页', () => {
    const harness = setup();
    harness.render();
    harness.runIdle();
    expect(harness.historyRequests).toEqual([]);

    harness.transport.publish({ type: 'state-feed-mode', mode: 'canonical' });
    harness.render();
    harness.runIdle();
    expect(harness.historyRequests).toEqual([CURSOR]);
    harness.host.unmount();
  });

  test('history 页没有重写终端时，快照以来的 live 帧不被注册表再写一遍', () => {
    const harness = setup();
    harness.transport.publish({ type: 'state-feed-mode', mode: 'canonical' });
    harness.render();
    const snapshot: GatewayPaneScreenSnapshot = {
      deviceId: 'dev',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      baseSeq: 0n,
      rows: 24,
      cols: 80,
      modes: 0,
      data: new Uint8Array(),
      historyCursor: CURSOR,
    };
    harness.paneSinks.dispatchPaneScreenSnapshot(snapshot);
    harness.paneSinks.dispatchPaneTerminalData({
      deviceId: 'dev',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      seqStart: 0n,
      seqEnd: 4n,
      data: new TextEncoder().encode('live'),
    });
    expect(harness.state.writes).toEqual(['live']);

    const page: GatewayPaneHistoryPage = {
      deviceId: 'dev',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      historyEpoch: HISTORY_EPOCH,
      lineStart: 50,
      lineEnd: 100,
      truncated: false,
      data: new Uint8Array(1),
      nextCursor: { paneEpoch: PANE_EPOCH, historyEpoch: HISTORY_EPOCH, beforeLine: 50 },
    };
    // 例如校验失败走了恢复：终端没重写，也没有待落地的页
    harness.state.outcome = { accepted: false, stale: false, rewritten: false };
    harness.state.pendingHistory = false;
    harness.paneSinks.dispatchPaneHistoryPage(page);
    expect(harness.state.writes).toEqual(['live']);

    harness.state.outcome = { accepted: true, stale: false, rewritten: true };
    harness.paneSinks.dispatchPaneHistoryPage({
      ...page,
      lineStart: 0,
      lineEnd: 50,
      nextCursor: null,
    });
    expect(harness.state.writes).toEqual(['live', 'live']);
    harness.host.unmount();
  });

  test('history 页结果区分重写 / 推迟落地 / 无需重写', () => {
    const harness = setup();
    harness.transport.publish({ type: 'state-feed-mode', mode: 'canonical' });
    harness.render();
    const sink = harness.sinks.at(-1);
    const page: GatewayPaneHistoryPage = {
      deviceId: 'dev',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      historyEpoch: HISTORY_EPOCH,
      lineStart: 0,
      lineEnd: 100,
      truncated: false,
      data: new Uint8Array(1),
      nextCursor: null,
    };

    harness.state.outcome = { accepted: true, stale: false, rewritten: true };
    expect(sink?.onHistoryPage?.(page)).toBe('rewritten');

    // 例如部分落地之后撞上预算：没有待落地的页，终端也没被重写
    harness.state.outcome = { accepted: false, stale: false, rewritten: false };
    harness.state.deferredHistory = false;
    expect(sink?.onHistoryPage?.(page)).toBe('noop');

    harness.state.outcome = { accepted: true, stale: false, rewritten: false };
    harness.state.altScreen = true;
    harness.state.deferredHistory = true;
    expect(sink?.onHistoryPage?.(page)).toBe('deferred');

    harness.state.outcome = { accepted: false, stale: true, rewritten: false };
    harness.state.deferredHistory = false;
    expect(sink?.onHistoryPage?.(page)).toBe('noop');
    harness.host.unmount();
  });

  test('最后一页落在备用屏里：回到主屏后补上落地，并回放快照以来的 live 帧（不抹掉 live 输出）', () => {
    const harness = setup();
    harness.transport.publish({ type: 'state-feed-mode', mode: 'canonical' });
    harness.render();
    harness.paneSinks.dispatchPaneScreenSnapshot({
      deviceId: 'dev',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      baseSeq: 0n,
      rows: 24,
      cols: 80,
      modes: 0,
      data: new Uint8Array(),
      historyCursor: CURSOR,
    });
    harness.runIdle();
    expect(harness.historyRequests).toEqual([CURSOR]);
    const live = (seqStart: bigint, text: string) =>
      harness.paneSinks.dispatchPaneTerminalData({
        deviceId: 'dev',
        paneId: '%1',
        paneEpoch: PANE_EPOCH,
        seqStart,
        seqEnd: seqStart + BigInt(text.length),
        data: new TextEncoder().encode(text),
      });

    // 请求在途时进入 TUI；最后一页到达，surface 因备用屏推迟落地
    harness.state.altScreen = true;
    live(0n, 'tui');
    harness.state.outcome = { accepted: true, stale: false, rewritten: false };
    harness.state.deferredHistory = true;
    harness.paneSinks.dispatchPaneHistoryPage({
      deviceId: 'dev',
      paneId: '%1',
      paneEpoch: PANE_EPOCH,
      historyEpoch: HISTORY_EPOCH,
      lineStart: 0,
      lineEnd: 100,
      truncated: false,
      data: new Uint8Array(1),
      nextCursor: null,
    });
    expect(harness.state.rewrites).toBe(0);

    // 退出 TUI，shell 输出提示符：下一次空闲时落地，重写之后回放快照以来的全部 live 帧
    harness.state.altScreen = false;
    live(3n, '$ ');
    expect(harness.state.writes).toEqual(['tui', '$ ']);
    harness.runIdle();
    expect(harness.state.rewrites).toBe(1);
    expect(harness.state.writes).toEqual(['tui', '$ ', '<rewrite>', 'tui', '$ ']);

    // 已停止跟踪：之后的 live 帧不再被回放
    live(5n, 'x');
    harness.runIdle();
    expect(harness.state.writes).toEqual(['tui', '$ ', '<rewrite>', 'tui', '$ ', 'x']);
    harness.host.unmount();
  });
});
