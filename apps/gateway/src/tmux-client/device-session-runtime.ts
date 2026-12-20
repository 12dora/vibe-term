import type { StateSnapshotPayload } from '@vibeterm/shared';
import { resolveCodexHeaderClick, writePaneInput } from './codex-click';
import type { InputCompletion } from './input-submission';

import { getDeviceById } from '../db';
import {
  type WindowMemoryTracker,
  createWindowMemoryRuntimeAdapter,
} from '../window-memory/runtime-adapter';
import type { PaneInfo } from './capture-history';
import type { LifecycleEventEmitter, TmuxConnectionOptions } from './connection-types';
import type { AtomicPaneCapture } from './control-mode-capture';
import {
  type HostLatencyListener,
  type HostLatencySample,
  HostLatencyTracker,
} from './host-latency-tracker';
import { LocalExternalTmuxConnection } from './local-external-connection';
import {
  type DeviceTreeOrderInput,
  MetadataProjection,
  type MetadataProjectionSnapshot,
} from './metadata-projection';
import {
  type PaneHistoryCaptureInfo,
  type PaneHistoryCursor,
  type PaneHistoryPage,
  PaneHistoryReader,
} from './pane-history-reader';
import { PaneInputLifecycle } from './pane-input-lifecycle';
import { PaneInputPacer } from './pane-input-pacer';
import type { PaneMouseFlags } from './pane-mouse-state';
import {
  type PaneIdentity,
  type PaneReplayPlan,
  PaneRetention,
  type PaneRetentionConsumerCallbacks,
  type PaneRetentionConsumerLease,
  type PaneRetentionLimits,
  type PaneRetentionStats,
  type PaneScreenCheckpoint,
  type PaneTerminalCursor,
} from './pane-retention';
import { clearSkippedPaneOutput } from './retention/skipped-output';
import { CanonicalScreenCapture } from './runtime/canonical-screen-capture';
import { type DeviceSessionRuntimeListener, RuntimeEventBridge } from './runtime/event-bridge';
import { WindowMemoryRuntimeFacade } from './runtime/window-memory-view';
import { loadedSshConnection } from './ssh-connection-lazy';

export type { DeviceSessionRuntimeListener };

export interface DeviceSessionRuntimeConnection {
  connect(): Promise<void>;
  disconnect(): void;
  isSessionClosedEmitted?(): boolean;
  requestSnapshot(): void;
  sendInput(paneId: string, data: string, ...completion: InputCompletion): void | Promise<void>;
  sendInputBytes?(
    paneId: string,
    data: Uint8Array,
    ...completion: InputCompletion
  ): void | Promise<void>;
  resizePane(paneId: string, cols: number, rows: number): void;
  selectPane(windowId: string, paneId: string): void;
  selectPaneWithSize(windowId: string, paneId: string, cols: number, rows: number): void;
  selectWindow(windowId: string): void;
  updateDefaultWorkingDir(dir: string | undefined): void;
  createWindow(name?: string, cwd?: string, detached?: boolean): void;
  closeWindow(windowId: string): void;
  closePane(paneId: string): void;
  splitPane(paneId: string, direction: 'h' | 'v', cwd?: string): void;
  resizePaneById(paneId: string, size: { cols?: number; rows?: number }): void;
  resizeWindow(windowId: string, cols: number, rows: number): void;
  selectLayout(windowId: string, preset: 'even-horizontal'): void;
  applyStackedLayout(windowId: string, cols: number, rows: number): void;
  focusPane(windowId: string, paneId: string): void;
  movePane(
    srcPaneId: string,
    dstPaneId: string,
    position: 'left' | 'right' | 'top' | 'bottom'
  ): void;
  breakPane(paneId: string): void;
  requestPaneHistory(paneId: string): Promise<void>;
  fetchPaneHistory(
    paneId: string,
    byteLimit?: number
  ): Promise<{ data: string; alternateScreen: boolean; modes: number } | null>;
  renameWindow(windowId: string, name: string): void;
  setWindowStyle(style: string): Promise<void>;
  signalThemeChange(paneId: string, theme: 'dark' | 'light'): void;
  capturePaneText(paneId: string, opts?: { historyLines?: number }): Promise<string>;
  getPaneInfo(paneId: string): Promise<PaneInfo>;
  capturePaneFrameAtBarrier?(
    paneId: string,
    historyLines: number,
    onBarrier: () => void
  ): Promise<AtomicPaneCapture>;
  getPaneHistoryCaptureInfo(paneId: string): Promise<PaneHistoryCaptureInfo>;
  capturePaneHistoryRange(
    paneId: string,
    startLine: number,
    endLine: number,
    maxOutputBytes: number
  ): Promise<string>;
  probeHostLatency?(): Promise<undefined | 'busy'>;
  /** 经控制通道读 pane 鼠标标志与前台命令（见 queryPaneMouseFlags） */
  queryPaneMouse?(paneId: string): Promise<PaneMouseFlags | null>;
  windowMemory?: WindowMemoryTracker | null;
}

export interface DeviceSessionRuntimeOptions {
  deviceId: string;
  deviceName?: string;
  notifyEvent?: LifecycleEventEmitter;
  createConnection?: (options: TmuxConnectionOptions) => DeviceSessionRuntimeConnection;
  /** 鼠标输入通道是否等待应用输出（见 PaneInputPacerOptions.outputGate），默认关 */
  inputOutputGate?: boolean;
}

function createDefaultConnection(options: TmuxConnectionOptions): DeviceSessionRuntimeConnection {
  const device = getDeviceById(options.deviceId);
  if (device?.type === 'local') {
    return new LocalExternalTmuxConnection(options);
  }
  return new (loadedSshConnection())(options);
}

export class DeviceSessionRuntime extends WindowMemoryRuntimeFacade {
  readonly deviceId: string;

  private readonly connection: DeviceSessionRuntimeConnection;
  private readonly metadataProjection: MetadataProjection;
  private readonly paneRetention = new PaneRetention();
  private readonly paneHistoryReader: PaneHistoryReader;
  private readonly inputLane: PaneInputPacer;
  private readonly inputLifecycle: PaneInputLifecycle;
  private readonly listeners = new Set<DeviceSessionRuntimeListener>();
  private readonly eventBridge: RuntimeEventBridge;
  private readonly screenCapture: CanonicalScreenCapture;
  private readonly hostLatency = new HostLatencyTracker({
    probe: () => this.connection.probeHostLatency?.(),
  });
  protected readonly windowMemoryRuntime = createWindowMemoryRuntimeAdapter(() => this.connection);
  private lastSnapshot: StateSnapshotPayload | null = null;
  private connectPromise: Promise<void> | null = null;
  private connectGeneration = 0;
  private terminated = false;
  private connected = false;
  private closeEmitted = false;
  private manualDisconnect = false;
  private connectionDisconnected = false;
  private resourcesDisposed = false;

  constructor(options: DeviceSessionRuntimeOptions) {
    super();
    this.deviceId = options.deviceId;
    this.inputLane = new PaneInputPacer(
      (paneId, bytes, ...completion) =>
        writePaneInput(this.connection, paneId, bytes, ...completion),
      undefined,
      undefined,
      undefined,
      {
        outputGate: options.inputOutputGate ?? false,
        codexHeader: (id, data, col) => resolveCodexHeaderClick(this.connection, id, data, col),
      }
    );
    this.inputLifecycle = new PaneInputLifecycle(this.inputLane);
    const createConnection = options.createConnection ?? createDefaultConnection;
    const runtime = this;

    this.eventBridge = new RuntimeEventBridge({
      get metadata() {
        return runtime.metadataProjection;
      },
      get paneRetention() {
        return runtime.paneRetention;
      },
      getHistoryReader: () => runtime.paneHistoryReader,
      getLastSnapshot: () => runtime.lastSnapshot,
      setLastSnapshot: (payload) => {
        runtime.lastSnapshot = payload;
      },
      broadcast: (action) => runtime.broadcast(action),
      handleUnexpectedClose: () => runtime.handleUnexpectedClose(),
    });

    this.metadataProjection = new MetadataProjection(this.deviceId, {
      deviceName: options.deviceName,
      ...this.eventBridge.metadataCallbacks(),
    });

    this.connection = createConnection({
      ...this.inputLifecycle.connectionOptions(
        this.eventBridge.connectionOptions({
          deviceId: this.deviceId,
          notifyEvent: options.notifyEvent,
        }),
        (paneId) => this.metadataProjection.hasPane(paneId)
      ),
      onHostLatencySample: (rttMs, hop) => this.hostLatency.record(rttMs, hop),
      windowMemory: this.windowMemoryRuntime.hooks,
    });
    const queryPaneMouse = this.connection.queryPaneMouse;
    this.inputLane.setMouseQuery(queryPaneMouse ? queryPaneMouse.bind(this.connection) : null);
    this.paneHistoryReader = new PaneHistoryReader(this.connection);
    this.screenCapture = new CanonicalScreenCapture({
      getPaneIdentity: (paneId) => this.getPaneIdentity(paneId),
      maxCheckpointBytesPerPane: () => this.paneRetention.maxCheckpointBytesPerPane,
      findProjectedPane: (paneId) =>
        this.lastSnapshot?.session?.windows
          .flatMap((window) => window.panes)
          .find((pane) => pane.id === paneId),
      getLatestCursor: (paneId) => this.paneRetention.getLatestCursor(paneId),
      get capturePaneFrameAtBarrier() {
        const capture = runtime.connection.capturePaneFrameAtBarrier;
        return capture ? capture.bind(runtime.connection) : undefined;
      },
      getPaneInfo: (paneId) => this.connection.getPaneInfo(paneId),
      capturePaneText: (paneId, opts) => this.connection.capturePaneText(paneId, opts),
      getPaneHistoryCaptureInfo: (paneId) => this.connection.getPaneHistoryCaptureInfo(paneId),
      createHistoryCursor: (paneId, paneEpoch, beforeLine) =>
        this.paneHistoryReader.createCursor(paneId, paneEpoch, beforeLine),
      storeScreenCheckpoint: (checkpoint) => {
        const stored = this.paneRetention.storeScreenCheckpoint(checkpoint);
        if (stored) clearSkippedPaneOutput(this.deviceId, checkpoint.paneId);
        return stored;
      },
    });
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  isConnected(): boolean {
    return this.connected && !this.terminated && !this.connectionDisconnected;
  }

  // 本次连接是否已因 session gone 发出 session_closed（供断开告警抑制双发）。
  get sessionClosedEmitted(): boolean {
    return this.connection.isSessionClosedEmitted?.() ?? false;
  }

  subscribe(listener: DeviceSessionRuntimeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async connect(): Promise<void> {
    if (this.terminated) {
      return Promise.reject(
        new Error(`Device session runtime already terminated: ${this.deviceId}`)
      );
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    const generation = ++this.connectGeneration;
    this.connectPromise = this.runConnect(generation);
    return this.connectPromise;
  }

  disconnect(): void {
    if (this.terminated) {
      return;
    }

    this.connectGeneration += 1;
    this.terminated = true;
    this.manualDisconnect = true;
    this.connectPromise = null;
    this.disconnectConnection();
    this.disposeRuntimeResources();
  }

  async shutdown(): Promise<void> {
    this.disconnect();
  }

  requestSnapshot(): void {
    this.connection.requestSnapshot();
  }

  getCurrentSnapshot(): StateSnapshotPayload | null {
    return this.lastSnapshot;
  }

  getMetadataSnapshot(): MetadataProjectionSnapshot {
    return this.metadataProjection.currentSnapshot();
  }

  /** 当前宿主一跳延迟估计（尚无样本时为 null）。 */
  getHostLatency(): HostLatencySample | null {
    return this.hostLatency.current();
  }

  onHostLatency(listener: HostLatencyListener): () => void {
    return this.hostLatency.subscribe(listener);
  }

  /**
   * 空闲补样探针的闸门：gate 为 null 时不发探针，否则每次发之前再问一次
   * （用户全部断开后即刻停探，不必等运行时释放）。
   */
  setHostLatencyProbeGate(gate: (() => boolean) | null): void {
    this.hostLatency.setProbeGate(gate);
  }

  getServerEpoch(): Uint8Array | null {
    return this.metadataProjection.serverEpoch;
  }

  getPaneIdentity(paneId: string): PaneIdentity | null {
    if (!this.metadataProjection.hasPane(paneId)) return null;
    const paneEpoch = this.metadataProjection.getPaneEpoch(paneId);
    return paneEpoch ? { paneId, paneEpoch } : null;
  }

  attachPaneConsumer(callbacks: PaneRetentionConsumerCallbacks): PaneRetentionConsumerLease {
    return this.inputLifecycle.trackConsumer(this.paneRetention.attachConsumer(callbacks));
  }

  getPaneRetentionStats(): PaneRetentionStats {
    return this.paneRetention.snapshotStats();
  }

  getPaneRetentionLimits(): PaneRetentionLimits {
    return this.paneRetention.snapshotLimits();
  }

  isPaneTerminalRetained(paneId: string): boolean {
    return this.paneRetention.isPaneRetained(paneId);
  }

  getPaneScreenCheckpoint(paneId: string): PaneScreenCheckpoint | null {
    return this.paneRetention.getScreenCheckpoint(paneId);
  }

  readPaneReplay(paneId: string, cursor: PaneTerminalCursor): PaneReplayPlan | null {
    return this.paneRetention.readReplay(paneId, cursor);
  }

  readPaneHistory(
    paneId: string,
    beforeCursor: PaneHistoryCursor | null,
    byteLimit: number
  ): Promise<PaneHistoryPage | null> {
    const identity = this.getPaneIdentity(paneId);
    if (!identity) return Promise.resolve(null);
    return this.paneHistoryReader.readPage(paneId, identity.paneEpoch, beforeCursor, byteLimit);
  }

  async captureCanonicalScreen(
    paneId: string,
    byteLimit: number
  ): Promise<PaneScreenCheckpoint | null> {
    const checkpoint = await this.screenCapture.capture(paneId, byteLimit);
    this.inputLane.refreshMouseState(paneId);
    return checkpoint;
  }

  get mouseReportsDropped(): number {
    return this.inputLane.mouseReportsDropped;
  }

  setCustomName(kind: 'window' | 'pane', nativeId: string, name: string | null): void {
    this.metadataProjection.setCustomName(kind, nativeId, name);
  }

  setTreeOrder(order: DeviceTreeOrderInput): void {
    this.metadataProjection.setTreeOrder(order);
  }

  sendInput(paneId: string, data: string): void {
    void this.inputLane.sendInputBytes(paneId, new TextEncoder().encode(data));
  }

  async sendInputAndWait(paneId: string, data: string): Promise<void> {
    if (!this.isConnected()) {
      throw new Error('Device session runtime not connected');
    }
    await this.inputLane.sendInputBytes(paneId, new TextEncoder().encode(data));
  }

  sendInputBytes(paneId: string, data: Uint8Array): void {
    void this.inputLane.sendInputBytes(paneId, data);
  }

  resizePane(paneId: string, cols: number, rows: number): void {
    this.connection.resizePane(paneId, cols, rows);
  }

  selectPane(windowId: string, paneId: string): void {
    this.connection.selectPane(windowId, paneId);
  }

  selectPaneWithSize(windowId: string, paneId: string, cols: number, rows: number): void {
    this.connection.selectPaneWithSize(windowId, paneId, cols, rows);
  }

  selectWindow(windowId: string): void {
    this.connection.selectWindow(windowId);
  }

  updateDefaultWorkingDir(dir: string | undefined): void {
    this.connection.updateDefaultWorkingDir(dir);
  }

  createWindow(name?: string, cwd?: string, detached?: boolean): void {
    this.connection.createWindow(name, cwd, detached);
  }

  closeWindow(windowId: string): void {
    for (const pane of this.lastSnapshot?.session?.windows.find((window) => window.id === windowId)
      ?.panes ?? []) {
      this.inputLane.dropPane(pane.id);
    }
    this.connection.closeWindow(windowId);
  }

  closePane(paneId: string): void {
    this.inputLane.dropPane(paneId);
    this.connection.closePane(paneId);
  }

  splitPane(paneId: string, direction: 'h' | 'v', cwd?: string): void {
    this.connection.splitPane(paneId, direction, cwd);
  }

  resizePaneById(paneId: string, size: { cols?: number; rows?: number }): void {
    this.connection.resizePaneById(paneId, size);
  }

  resizeWindow(windowId: string, cols: number, rows: number): void {
    this.connection.resizeWindow(windowId, cols, rows);
  }

  selectLayout(windowId: string, preset: 'even-horizontal'): void {
    this.connection.selectLayout(windowId, preset);
  }

  applyStackedLayout(windowId: string, cols: number, rows: number): void {
    this.connection.applyStackedLayout(windowId, cols, rows);
  }

  focusPane(windowId: string, paneId: string): void {
    this.connection.focusPane(windowId, paneId);
  }

  movePane(
    srcPaneId: string,
    dstPaneId: string,
    position: 'left' | 'right' | 'top' | 'bottom'
  ): void {
    this.connection.movePane(srcPaneId, dstPaneId, position);
  }

  breakPane(paneId: string): void {
    this.connection.breakPane(paneId);
  }

  async requestPaneHistory(paneId: string): Promise<void> {
    return this.connection.requestPaneHistory(paneId);
  }

  async fetchPaneHistory(
    paneId: string,
    byteLimit?: number
  ): Promise<{ data: string; alternateScreen: boolean; modes: number } | null> {
    return this.connection.fetchPaneHistory(paneId, byteLimit);
  }

  renameWindow(windowId: string, name: string): void {
    this.connection.renameWindow(windowId, name);
  }

  setWindowStyle(style: string): Promise<void> {
    return this.connection.setWindowStyle(style);
  }

  signalThemeChange(paneId: string, theme: 'dark' | 'light'): void {
    this.connection.signalThemeChange(paneId, theme);
  }

  async capturePaneText(paneId: string, opts?: { historyLines?: number }): Promise<string> {
    return this.connection.capturePaneText(paneId, opts);
  }

  async getPaneInfo(paneId: string): Promise<PaneInfo> {
    return this.connection.getPaneInfo(paneId);
  }

  private wasConnectAbandoned(generation: number): boolean {
    return this.connectGeneration !== generation || this.manualDisconnect;
  }

  private async runConnect(generation: number): Promise<void> {
    try {
      await this.connection.connect();
      if (this.wasConnectAbandoned(generation)) {
        return;
      }
      this.connected = true;
    } catch (error) {
      if (this.wasConnectAbandoned(generation)) {
        return;
      }
      if (!this.connectionDisconnected) {
        this.manualDisconnect = true;
        try {
          this.disconnectConnection();
        } catch (disconnectError) {
          console.error(
            `[tmux-client] failed to disconnect after connect error: ${this.deviceId}`,
            disconnectError
          );
        }
      }
      this.terminated = true;
      this.disposeRuntimeResources();
      this.connectPromise = null;
      throw error;
    }
  }

  private disconnectConnection(): void {
    if (this.connectionDisconnected) {
      return;
    }
    this.connectionDisconnected = true;
    this.connected = false;
    this.connection.disconnect();
  }

  private disposeRuntimeResources(): void {
    if (this.resourcesDisposed) {
      return;
    }
    this.resourcesDisposed = true;
    this.hostLatency.dispose();
    this.inputLifecycle.dispose();
    this.metadataProjection.dispose();
    this.paneRetention.dispose();
    this.paneHistoryReader.dispose();
  }

  private handleUnexpectedClose(): void {
    if (this.manualDisconnect || this.closeEmitted) {
      return;
    }
    this.closeEmitted = true;
    this.terminated = true;
    this.connectPromise = null;
    this.inputLifecycle.dispose();
    this.broadcast((listener) => listener.onClose?.());
  }

  private broadcast(action: (listener: DeviceSessionRuntimeListener) => void): void {
    for (const listener of this.listeners) {
      try {
        action(listener);
      } catch (error) {
        console.error('[tmux-client] listener callback failed:', error);
      }
    }
  }
}

export function createDeviceSessionRuntime(
  options: DeviceSessionRuntimeOptions
): DeviceSessionRuntime {
  return new DeviceSessionRuntime(options);
}
