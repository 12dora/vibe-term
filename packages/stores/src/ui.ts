import { THEME_MODES, type ThemeMode } from '@vibeterm/shared';
import { DEFAULT_FONT_ID, type ThemePreset, isThemePreset } from '@vibeterm/theme';
import { type StoreApi, create } from 'zustand';
import { persist } from 'zustand/middleware';
import { type PredictiveEchoMode, normalizePredictiveEchoMode } from './predictive-echo';
import type { RuntimeCore } from './runtime';
import { pruneStaleSidebarFilesVisibility } from './sidebar-device-visibility';
import { migrateStorageKey } from './storage-migration';
import {
  type DeferredPersistOptions,
  browserStorage,
  createDeferredPersistStorage,
} from './ui-persist';

export type SidebarTab = 'panes' | 'agent' | 'files';

const SIDEBAR_TABS: readonly SidebarTab[] = ['panes', 'agent', 'files'];

/** 落盘的分栏可能被手工改坏或来自已下线的版本，非法值一律退回默认栏 */
function normalizeSidebarTab(value: unknown): SidebarTab {
  return SIDEBAR_TABS.includes(value as SidebarTab) ? (value as SidebarTab) : 'panes';
}

/** 持久化的 `key -> boolean` 偏好表可能被手工改坏，只保留合法的布尔项 */
function normalizeBooleanMap(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const normalized: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(value)) {
    if (typeof flag === 'boolean') {
      normalized[key] = flag;
    }
  }
  return normalized;
}

/** 持久化的 id 顺序表可能被手工改坏，只保留非空字符串并去重 */
function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

// 预设名单会随版本增删，localStorage 里可能残留已下线的 id（会命中不存在的 CSS 规则）。
function normalizeThemePreset(value: unknown): ThemePreset | null {
  return isThemePreset(value) ? value : null;
}

interface PersistedThemeState {
  theme?: ThemeMode;
  themePreset?: ThemePreset | null;
}

/** 从持久化 JSON 中取外观/预设；缺字段即「未写过」，不参与同步（区别于显式的 null 预设） */
function readPersistedThemeState(raw: string | null): PersistedThemeState {
  if (!raw) {
    return {};
  }
  let state: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as { state?: unknown } | null;
    if (!parsed?.state || typeof parsed.state !== 'object') {
      return {};
    }
    state = parsed.state as Record<string, unknown>;
  } catch {
    return {};
  }

  const snapshot: PersistedThemeState = {};
  const theme = THEME_MODES.find((mode) => mode === state.theme);
  if (theme) {
    snapshot.theme = theme;
  }
  if ('themePreset' in state) {
    snapshot.themePreset = normalizeThemePreset(state.themePreset);
  }
  return snapshot;
}

function readStorageItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

// 终端字体设置默认值（与 ghostty-terminal 内置默认保持一致）。
const DEFAULT_TERMINAL_FONT_SIZE = 13;
const DEFAULT_TERMINAL_LINE_HEIGHT = 1.2;

// 手机虚拟键盘弹出时的页面避让策略（issue #27）。
// lift=页面平移（整页上移，终端尺寸不变，0.12.0 现状）；
// resize=终端缩放（缩到键盘上方可用高度，会触发远端 resize）；
// follow=光标对齐（按光标位置上移，光标始终在键盘上方，终端尺寸不变）。
export type KeyboardBehaviorMode = 'lift' | 'resize' | 'follow';

export type TerminalCopyMode = 'button' | 'auto';

const TERMINAL_COPY_MODES: readonly TerminalCopyMode[] = ['button', 'auto'];

function normalizeTerminalCopyMode(value: unknown): TerminalCopyMode {
  return TERMINAL_COPY_MODES.includes(value as TerminalCopyMode)
    ? (value as TerminalCopyMode)
    : 'button';
}

export interface UIState {
  sidebarCollapsed: boolean;
  sidebarTab: SidebarTab;
  sidebarDeviceExpanded: Record<string, boolean>;
  /** 设备是否出现在侧边栏终端页；key 为 `${runtimeNodeId}:${deviceId}`（见 sidebar-device-visibility.ts） */
  sidebarDeviceVisibility: Record<string, boolean>;
  /** 设备的目录是否出现在侧边栏文件页；同一套复合键，缺省跟随「该设备是否配了目录」 */
  sidebarFilesVisibility: Record<string, boolean>;
  /** 设备管理页文件夹的展开态；key 为文件夹 id，缺键视为展开 */
  deviceFolderExpanded: Record<string, boolean>;
  /** 侧边栏 node 分节的手工顺序（mesh node id）；未列出的 node 按 API 顺序排在后面 */
  sidebarNodeOrder: string[];
  /**
   * 侧边栏 node 分节的展开态；key 为 `${sidebarTab}:${runtimeNodeId}`（终端页与文件页各记一份）。
   * 缺键即「用户没表过态」，由各栏自己的缺省决定（终端页折叠、文件页展开）。
   * 展开与否决定宿主挂不挂该 node 的运行时，所以必须按浏览器持久化：手机与桌面各留各的选择。
   */
  sidebarNodeExpansion: Record<string, boolean>;
  inputMode: 'direct' | 'editor';
  editorSendWithEnter: boolean;
  theme: 'light' | 'dark';
  themePreset: ThemePreset | null;
  keyboardBehaviorMode: KeyboardBehaviorMode;
  terminalCopyMode: TerminalCopyMode;
  predictiveEcho: PredictiveEchoMode;
  /** 全屏 / 鼠标上报 / 隐藏光标（应用自绘光标）的 TUI 内也做预测回显 */
  predictiveEchoInTui: boolean;
  editorHistory: string[];
  editorDrafts: Record<string, string>;
  // 终端字体（每设备本地持久化）：字号/行高仅作用于终端，字体族经 --font-mono 全应用统一。
  terminalFontSize: number;
  terminalLineHeight: number;
  terminalFontId: string;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setSidebarDeviceExpanded: (deviceId: string, expanded: boolean) => void;
  /** key 由 `sidebarDeviceVisibilityKey(runtimeNodeId, deviceId)` 生成 */
  setSidebarDeviceVisibility: (key: string, visible: boolean) => void;
  /** key 由 `sidebarDeviceVisibilityKey(runtimeNodeId, deviceId)` 生成 */
  setSidebarFilesVisibility: (key: string, visible: boolean) => void;
  /** 拿到某 node 权威的目录列表后调用：清掉没有目录 / 已删除设备上残留的「打开」键。 */
  pruneSidebarFilesVisibility: (
    runtimeNodeId: string,
    deviceIdsWithRoots: ReadonlySet<string>
  ) => void;
  setDeviceFolderExpanded: (folderId: string, expanded: boolean) => void;
  setSidebarNodeOrder: (nodeIds: string[]) => void;
  /** key 为 `${sidebarTab}:${runtimeNodeId}` */
  setSidebarNodeExpansion: (key: string, expanded: boolean) => void;
  setInputMode: (mode: 'direct' | 'editor') => void;
  setKeyboardBehaviorMode: (mode: KeyboardBehaviorMode) => void;
  setTerminalCopyMode: (mode: TerminalCopyMode) => void;
  setPredictiveEcho: (mode: PredictiveEchoMode) => void;
  setPredictiveEchoInTui: (enabled: boolean) => void;
  setEditorSendWithEnter: (enabled: boolean) => void;
  setTheme: (theme: 'light' | 'dark') => void;
  setThemePreset: (preset: ThemePreset | null) => void;
  /** 从共享的 localStorage 快照补齐外观/预设（同源另一标签页改过时用） */
  syncThemeFromStorage: () => void;
  addEditorHistory: (text: string) => void;
  setEditorDraft: (draftKey: string, text: string) => void;
  removeEditorDraft: (draftKey: string) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalLineHeight: (height: number) => void;
  setTerminalFontId: (fontId: string) => void;
}

/**
 * 落盘状态 → 内存状态。
 *
 * 两件事：丢弃旧版本 localStorage 里残留的 sidebarSections（否则默认 merge 会把它带回来），
 * 以及把手工改坏的偏好表归一化（非法项直接丢掉，不让它进内存）。
 */
function mergePersistedUIState(persisted: unknown, current: UIState): UIState {
  const {
    sidebarSections: _legacySections,
    sidebarTab,
    sidebarDeviceExpanded,
    sidebarDeviceVisibility,
    sidebarFilesVisibility,
    deviceFolderExpanded,
    sidebarNodeOrder,
    sidebarNodeExpansion,
    themePreset,
    terminalCopyMode,
    predictiveEcho,
    predictiveEchoInTui,
    ...rest
  } = (persisted ?? {}) as Partial<UIState> & { sidebarSections?: unknown };
  return {
    ...current,
    ...rest,
    sidebarTab: normalizeSidebarTab(sidebarTab),
    terminalCopyMode: normalizeTerminalCopyMode(terminalCopyMode),
    predictiveEcho: normalizePredictiveEchoMode(predictiveEcho),
    predictiveEchoInTui: typeof predictiveEchoInTui === 'boolean' ? predictiveEchoInTui : true,
    sidebarDeviceExpanded: normalizeBooleanMap(sidebarDeviceExpanded),
    sidebarDeviceVisibility: normalizeBooleanMap(sidebarDeviceVisibility),
    sidebarFilesVisibility: normalizeBooleanMap(sidebarFilesVisibility),
    deviceFolderExpanded: normalizeBooleanMap(deviceFolderExpanded),
    sidebarNodeOrder: normalizeIdList(sidebarNodeOrder),
    sidebarNodeExpansion: normalizeBooleanMap(sidebarNodeExpansion),
    themePreset: normalizeThemePreset(themePreset),
  };
}

/** 落盘字段面；`partialize` 的产出与它一一对应 */
type UIPersistedState = Pick<
  UIState,
  | 'sidebarCollapsed'
  | 'sidebarTab'
  | 'sidebarDeviceExpanded'
  | 'sidebarDeviceVisibility'
  | 'sidebarFilesVisibility'
  | 'deviceFolderExpanded'
  | 'sidebarNodeOrder'
  | 'sidebarNodeExpansion'
  | 'inputMode'
  | 'editorSendWithEnter'
  | 'theme'
  | 'themePreset'
  | 'keyboardBehaviorMode'
  | 'terminalCopyMode'
  | 'predictiveEcho'
  | 'predictiveEchoInTui'
  | 'editorHistory'
  | 'editorDrafts'
  | 'terminalFontSize'
  | 'terminalLineHeight'
  | 'terminalFontId'
>;

// sidebarTab 也落盘：PWA 冷启动回到用户上次待的那一栏（非法值在 merge 时退回 'panes'）。
function partializeUIState(state: UIState): UIPersistedState {
  return {
    sidebarCollapsed: state.sidebarCollapsed,
    sidebarTab: state.sidebarTab,
    sidebarDeviceExpanded: state.sidebarDeviceExpanded,
    sidebarDeviceVisibility: state.sidebarDeviceVisibility,
    sidebarFilesVisibility: state.sidebarFilesVisibility,
    deviceFolderExpanded: state.deviceFolderExpanded,
    sidebarNodeOrder: state.sidebarNodeOrder,
    sidebarNodeExpansion: state.sidebarNodeExpansion,
    inputMode: state.inputMode,
    editorSendWithEnter: state.editorSendWithEnter,
    theme: state.theme,
    themePreset: state.themePreset,
    keyboardBehaviorMode: state.keyboardBehaviorMode,
    terminalCopyMode: state.terminalCopyMode,
    predictiveEcho: state.predictiveEcho,
    predictiveEchoInTui: state.predictiveEchoInTui,
    editorHistory: state.editorHistory,
    editorDrafts: state.editorDrafts,
    terminalFontSize: state.terminalFontSize,
    terminalLineHeight: state.terminalLineHeight,
    terminalFontId: state.terminalFontId,
  };
}

export interface CreateUIStoreOptions {
  /** 测试注入用；缺省走 setTimeout + window.localStorage */
  persistStorage?: Omit<DeferredPersistOptions<UIPersistedState>, 'deferredKeys'>;
  /** 由 createAppRuntime 传入，dispose 时卸掉离场监听并取消未落盘定时器 */
  disposers?: Array<() => void>;
}

// 草稿延后落盘：editor 模式每敲一个键都会 set，同步序列化 + 写盘全在输入关键路径上。
// 终端字号/行高同理——设置面板的数字框按住上下箭头会连续 set，落盘不该跟着抖。
function createUIPersistStorage(options: CreateUIStoreOptions) {
  return createDeferredPersistStorage<UIPersistedState>({
    ...options.persistStorage,
    deferredKeys: ['editorDrafts', 'terminalFontSize', 'terminalLineHeight'],
  });
}

function uiStorageKeyFor(prefix: string, options: CreateUIStoreOptions): string {
  const key = `${prefix}vibeterm-ui`;
  migrateStorageKey(options.persistStorage?.storage ?? browserStorage(), `${prefix}tmex-ui`, key);
  return key;
}

function sidebarVisibilityActions(
  set: StoreApi<UIState>['setState']
): Pick<
  UIState,
  'setSidebarDeviceVisibility' | 'setSidebarFilesVisibility' | 'pruneSidebarFilesVisibility'
> {
  return {
    setSidebarDeviceVisibility: (key, visible) =>
      set((state) => ({
        sidebarDeviceVisibility: { ...state.sidebarDeviceVisibility, [key]: visible },
      })),
    setSidebarFilesVisibility: (key, visible) =>
      set((state) => ({
        sidebarFilesVisibility: { ...state.sidebarFilesVisibility, [key]: visible },
      })),
    pruneSidebarFilesVisibility: (runtimeNodeId, deviceIdsWithRoots) =>
      set((state) => {
        const next = pruneStaleSidebarFilesVisibility(
          state.sidebarFilesVisibility,
          runtimeNodeId,
          deviceIdsWithRoots
        );
        return next === state.sidebarFilesVisibility ? state : { sidebarFilesVisibility: next };
      }),
  };
}

export function createUIStore(
  core: Pick<RuntimeCore, 'storagePrefix'>,
  options: CreateUIStoreOptions = {}
) {
  const storageKey = uiStorageKeyFor(core.storagePrefix, options);
  const persisted = createUIPersistStorage(options);

  const store = create<UIState>()(
    persist(
      (set, get) => ({
        sidebarCollapsed: false,
        sidebarTab: 'panes',
        sidebarDeviceExpanded: {},
        sidebarDeviceVisibility: {},
        sidebarFilesVisibility: {},
        deviceFolderExpanded: {},
        sidebarNodeOrder: [],
        sidebarNodeExpansion: {},
        inputMode: 'direct',
        editorSendWithEnter: true,
        theme: 'dark',
        themePreset: null,
        keyboardBehaviorMode: 'follow',
        terminalCopyMode: 'button',
        predictiveEcho: 'auto',
        predictiveEchoInTui: true,
        editorHistory: [],
        editorDrafts: {},
        terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
        terminalLineHeight: DEFAULT_TERMINAL_LINE_HEIGHT,
        terminalFontId: DEFAULT_FONT_ID,

        setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
        setSidebarTab: (tab) => set({ sidebarTab: tab }),
        setSidebarDeviceExpanded: (deviceId, expanded) =>
          set((state) => ({
            sidebarDeviceExpanded: { ...state.sidebarDeviceExpanded, [deviceId]: expanded },
          })),
        ...sidebarVisibilityActions(set),
        setDeviceFolderExpanded: (folderId, expanded) =>
          set((state) => ({
            deviceFolderExpanded: { ...state.deviceFolderExpanded, [folderId]: expanded },
          })),
        setSidebarNodeOrder: (nodeIds) => set({ sidebarNodeOrder: normalizeIdList(nodeIds) }),
        setSidebarNodeExpansion: (key, expanded) =>
          set((state) => ({
            sidebarNodeExpansion: { ...state.sidebarNodeExpansion, [key]: expanded },
          })),
        setInputMode: (mode) => set({ inputMode: mode }),
        setKeyboardBehaviorMode: (mode) => set({ keyboardBehaviorMode: mode }),
        setTerminalCopyMode: (mode) => set({ terminalCopyMode: mode }),
        setPredictiveEcho: (mode) => set({ predictiveEcho: normalizePredictiveEchoMode(mode) }),
        setPredictiveEchoInTui: (enabled) => set({ predictiveEchoInTui: enabled === true }),
        setEditorSendWithEnter: (enabled) => set({ editorSendWithEnter: enabled }),
        setTheme: (theme) => set({ theme }),
        setThemePreset: (preset) => set({ themePreset: normalizeThemePreset(preset) }),
        syncThemeFromStorage: () => {
          const snapshot = readPersistedThemeState(readStorageItem(storageKey));
          const state = get();
          const patch: { theme?: 'light' | 'dark'; themePreset?: ThemePreset | null } = {};
          if (snapshot.theme && snapshot.theme !== state.theme) {
            patch.theme = snapshot.theme;
          }
          if (snapshot.themePreset !== undefined && snapshot.themePreset !== state.themePreset) {
            patch.themePreset = snapshot.themePreset;
          }
          // 无差异不 set：同值回写会与另一标签页的监听互相触发
          if (patch.theme !== undefined || patch.themePreset !== undefined) {
            set(patch);
          }
        },
        setTerminalFontSize: (size) => set({ terminalFontSize: size }),
        setTerminalLineHeight: (height) => set({ terminalLineHeight: height }),
        setTerminalFontId: (fontId) => set({ terminalFontId: fontId }),

        addEditorHistory: (text) =>
          set((state) => ({
            editorHistory: [text, ...state.editorHistory.slice(0, 49)],
          })),

        setEditorDraft: (draftKey, text) =>
          set((state) => ({
            editorDrafts: {
              ...state.editorDrafts,
              [draftKey]: text,
            },
          })),

        removeEditorDraft: (draftKey) =>
          set((state) => {
            if (!(draftKey in state.editorDrafts)) {
              return state;
            }
            const nextDrafts = { ...state.editorDrafts };
            delete nextDrafts[draftKey];
            return { editorDrafts: nextDrafts };
          }),
      }),
      {
        name: storageKey,
        storage: persisted.storage,
        partialize: partializeUIState,
        merge: mergePersistedUIState,
      }
    )
  );

  const unsubTheme = subscribeThemeStorageSync(store, storageKey);
  const unsubFlush = subscribeDraftPersistFlush(persisted.flush);
  options.disposers?.push(() => {
    unsubTheme();
    unsubFlush();
    persisted.dispose();
  });
  return store;
}

/**
 * 延后的草稿必须在页面离场前落盘：标签页被切到后台后浏览器随时可能把它整个丢掉，
 * `pagehide` 是移动端 Safari 唯一可靠的卸载信号（`beforeunload` 在 BFCache 下不触发）。
 */
function subscribeDraftPersistFlush(flush: () => void): () => void {
  const doc = typeof document === 'undefined' ? null : document;
  const onVisibility = () => {
    if (!doc || doc.visibilityState !== 'hidden') return;
    flush();
  };
  const onPageHide = () => flush();
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibility);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide);
  }
  return () => {
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibility);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', onPageHide);
    }
  };
}

export type UIStore = ReturnType<typeof createUIStore>;

/**
 * 同源多标签页共用一份 localStorage：另一标签页改了外观/预设后本页内存 store 仍是旧值，
 * 随后到达的 S2C 外观帧会据此误判失配，把对方刚写入的预设清成 null 并回写覆盖。
 */
function subscribeThemeStorageSync(
  store: { getState: () => UIState },
  storageKey: string
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey) {
      return;
    }
    store.getState().syncThemeFromStorage();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}
