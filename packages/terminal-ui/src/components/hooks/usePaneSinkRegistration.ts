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
// 挂载（本地拓扑给得出 pane id 即挂），订阅这条信号才能在协商完成的那一刻发出首屏请求。
function useAtomicScreenCapability(runtime: ReturnType<typeof useRuntime>): boolean {
  const subscribeFeedMode = useCallback(
    (onChange: () => void) =>
      runtime.transport.onEvent((event) => {
        if (event.type === 'state-feed-mode') onChange();
      }),
    [runtime]
  );
  return useSyncExternalStore(
    subscribeFeedMode,
    () => runtime.transport.capabilities.atomicScreen,
    () => runtime.transport.capabilities.atomicScreen
  );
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
  const fetchPaneHistory = useTmuxStore((state) => state.fetchPaneHistory);
  // 首屏只按终端实例请求一次：实例换代（重试、字体变更）才重新请求，
  // deviceId/paneId 变动不触发第二次。
  const screenRequestedForRef = useRef<CompatibleTerminalLike | null>(null);
  const backfillRef = useRef<HistoryBackfillController<GatewayHistoryCursor> | null>(null);
  // 经 ref 读：挂起状态翻转不能重建控制器，否则在途标记丢失后会用同一游标再请求一次，
  // 拿回重复页反而触发整屏重取。
  const renderSuspendedRef = useLatestRef(renderSuspended);

  const paneSink: PaneSink | null = useMemo(() => {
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
        const surface = surfaceRef.current;
        surface?.applyHistoryPage(page);
        backfillRef.current?.handlePageArrived();
        // 页尚未落地时终端没有重排，注册表此时回放快照后的 live 帧会写重
        return !surface?.hasPendingHistory();
      },
      onRebase: (reason) => surfaceRef.current?.rebase(reason),
    };
  }, [deviceId, instance, paneId, surfaceRef]);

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

  const atomicScreen = useAtomicScreenCapability(runtime);

  useEffect(() => {
    if (!instance || !atomicScreen || screenRequestedForRef.current === instance) {
      return;
    }
    screenRequestedForRef.current = instance;
    requestPaneScreen(deviceId, paneId);
  }, [atomicScreen, deviceId, instance, paneId, requestPaneScreen]);

  useEffect(() => {
    if (!instance || !runtime.transport.capabilities.cursorHistory) return;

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
      flushPending: () => surfaceRef.current?.flushPendingHistory(),
      request: (cursor) => fetchPaneHistory(deviceId, paneId, cursor),
      deadlineMs: () => historyRequestDeadlineMs(runtime.transport.latencyMs),
    });
    backfillRef.current = controller;
    controller.schedule();
    return () => {
      controller.dispose();
      if (backfillRef.current === controller) backfillRef.current = null;
    };
  }, [deviceId, fetchPaneHistory, instance, paneId, renderSuspendedRef, runtime, surfaceRef]);

  useEffect(() => {
    if (!renderSuspended) backfillRef.current?.schedule();
  }, [renderSuspended]);
}
