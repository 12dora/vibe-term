import { useRuntime, useTmuxStore } from '@vibeterm/stores/react';
import type { GatewayHistoryCursor } from '@vibeterm/ws-client';
import type { PaneSink } from '@vibeterm/ws-client/pane-sink-registry';
import type { CompatibleTerminalLike } from 'ghostty-terminal';
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { TerminalSurface } from '../TerminalSurface';
import { HistoryBackfillController, historyRequestDeadlineMs } from '../paneHistoryRequest';
import type { TerminalRenderTarget } from '../terminal-snapshot';
import { useLatestRef } from './useLatestRef';

export interface UsePaneSinkRegistrationOptions {
  deviceId: string;
  paneId: string;
  instance: CompatibleTerminalLike | null;
  surfaceRef: RefObject<TerminalSurface<TerminalRenderTarget> | null>;
  /** 是否把本 pane 计入 wire 订阅集合（默认 true）；sink 注册与之无关，恒生效 */
  subscribe?: boolean;
  /** 保活池里的隐藏实例：渲染挂起期间不后台拉 history */
  renderSuspended?: boolean;
}

// canonical 能力是连接协商出来的，翻转时不会自己触发重渲染：终端现在可能先于 WS READY
// 挂载（本地拓扑给得出 pane id 即挂），订阅这条信号才能在协商完成的那一刻发出首屏请求、
// 建起 history 回填。
function useFeedCapability(
  runtime: ReturnType<typeof useRuntime>,
  capability: 'atomicScreen' | 'cursorHistory'
): boolean {
  const subscribeFeedMode = useCallback(
    (onChange: () => void) =>
      runtime.transport.onEvent((event) => {
        if (event.type === 'state-feed-mode') onChange();
      }),
    [runtime]
  );
  const read = () => runtime.transport.capabilities[capability];
  return useSyncExternalStore(subscribeFeedMode, read, read);
}

type SurfaceRef = RefObject<TerminalSurface<TerminalRenderTarget> | null>;
type BackfillRef = RefObject<HistoryBackfillController<GatewayHistoryCursor> | null>;

// 把 gateway 的 live/snapshot/history/rebase 回调接到当前渲染面；同时通知 history 回填控制器。
function usePaneSinkFor(
  deviceId: string,
  paneId: string,
  instance: CompatibleTerminalLike | null,
  surfaceRef: SurfaceRef,
  backfillRef: BackfillRef
): PaneSink | null {
  return useMemo(() => {
    if (!instance) {
      return null;
    }

    return {
      onOutput: (data, frame) => {
        surfaceRef.current?.write(frame ?? { deviceId, paneId, data });
        backfillRef.current?.handleOutput();
      },
      onScreenSnapshot: (snapshot) => {
        surfaceRef.current?.replace(snapshot);
        backfillRef.current?.handleSnapshot();
      },
      onHistoryPage: (page) => {
        // 先入账再续发：游标要等 applyHistoryPage 推进后才指向更旧的一页
        const outcome = surfaceRef.current?.applyHistoryPage(page);
        const flushed = !outcome?.stale && (backfillRef.current?.handlePageArrived() ?? false);
        // 只有本次回调真的重写了终端，注册表才回放快照后的 live 帧；否则那些帧已在终端上，再写就重了
        if (outcome?.rewritten || flushed) return 'rewritten';
        return surfaceRef.current?.hasDeferredHistory() ? 'deferred' : 'noop';
      },
      onRebase: (reason) => surfaceRef.current?.rebase(reason),
    };
  }, [backfillRef, deviceId, instance, paneId, surfaceRef]);
}

// 首屏后的 history 后台回填：控制器随终端实例与 cursorHistory 能力建起，挂起恢复时补一次调度。
function usePaneHistoryBackfill({
  runtime,
  deviceId,
  paneId,
  instance,
  surfaceRef,
  backfillRef,
  renderSuspended,
}: {
  runtime: ReturnType<typeof useRuntime>;
  deviceId: string;
  paneId: string;
  instance: CompatibleTerminalLike | null;
  surfaceRef: SurfaceRef;
  backfillRef: BackfillRef;
  renderSuspended: boolean;
}): void {
  const fetchPaneHistory = useTmuxStore((state) => state.fetchPaneHistory);
  const cursorHistory = useFeedCapability(runtime, 'cursorHistory');
  // 经 ref 读：挂起状态翻转不能重建控制器，否则在途标记丢失后会用同一游标再请求一次，
  // 拿回重复页反而触发整屏重取。
  const renderSuspendedRef = useLatestRef(renderSuspended);

  useEffect(() => {
    if (!instance || !cursorHistory) return;

    const controller = new HistoryBackfillController<GatewayHistoryCursor>({
      isVisible: () => !renderSuspendedRef.current,
      getCursor: () => surfaceRef.current?.getNextHistoryCursor() ?? null,
      isAltScreen: () => surfaceRef.current?.isAlternateScreen() ?? false,
      isScrolledUp: () => {
        const distance =
          instance.viewportDistanceFromBottom?.() ??
          instance.buffer.active.baseY - instance.buffer.active.viewportY;
        return distance > 0;
      },
      flushPending: () => surfaceRef.current?.flushPendingHistory() ?? false,
      applyDeferred: () => {
        const surface = surfaceRef.current;
        if (!surface?.hasDeferredHistory()) return;
        runtime.paneSinks.rewritePaneHistory(deviceId, paneId, () => surface.flushPendingHistory());
      },
      request: (cursor) => fetchPaneHistory(deviceId, paneId, cursor),
      deadlineMs: () => historyRequestDeadlineMs(runtime.transport.latencyMs),
    });
    backfillRef.current = controller;
    controller.schedule();
    return () => {
      controller.dispose();
      if (backfillRef.current === controller) backfillRef.current = null;
    };
  }, [
    backfillRef,
    cursorHistory,
    deviceId,
    fetchPaneHistory,
    instance,
    paneId,
    renderSuspendedRef,
    runtime,
    surfaceRef,
  ]);

  useEffect(() => {
    if (!renderSuspended) backfillRef.current?.schedule();
  }, [backfillRef, renderSuspended]);
}

/**
 * pane 数据面：把 gateway 的 live/snapshot/history/rebase 接进当前渲染面，
 * 并负责 pane 挂载、首屏请求与首屏后的 history 后台一次取满。
 */
export function usePaneSinkRegistration({
  deviceId,
  paneId,
  instance,
  surfaceRef,
  subscribe = true,
  renderSuspended = false,
}: UsePaneSinkRegistrationOptions): void {
  const runtime = useRuntime();
  const mountPane = useTmuxStore((state) => state.mountPane);
  const requestPaneScreen = useTmuxStore((state) => state.requestPaneScreen);
  // 首屏只按终端实例请求一次：实例换代（重试、字体变更）才重新请求，
  // deviceId/paneId 变动不触发第二次。
  const screenRequestedForRef = useRef<CompatibleTerminalLike | null>(null);
  const backfillRef: BackfillRef = useRef<HistoryBackfillController<GatewayHistoryCursor> | null>(
    null
  );

  const paneSink = usePaneSinkFor(deviceId, paneId, instance, surfaceRef, backfillRef);

  useEffect(() => {
    if (!paneSink || !deviceId || !paneId) {
      return;
    }
    return runtime.paneSinks.registerPaneSink(deviceId, paneId, paneSink);
  }, [paneSink, deviceId, paneId, runtime]);

  // sink 注册（上一个 effect）与订阅贡献分开：退订时 sink 仍在，
  // 网关也不再发这个 pane 的输出，sink 注册表因此不会开始缓冲。
  useEffect(() => {
    if (!subscribe || !deviceId || !paneId) return;
    return mountPane(deviceId, paneId);
  }, [deviceId, mountPane, paneId, subscribe]);

  const atomicScreen = useFeedCapability(runtime, 'atomicScreen');

  useEffect(() => {
    if (!instance || !atomicScreen || screenRequestedForRef.current === instance) {
      return;
    }
    screenRequestedForRef.current = instance;
    requestPaneScreen(deviceId, paneId);
  }, [atomicScreen, deviceId, instance, paneId, requestPaneScreen]);

  usePaneHistoryBackfill({
    runtime,
    deviceId,
    paneId,
    instance,
    surfaceRef,
    backfillRef,
    renderSuspended,
  });
}
