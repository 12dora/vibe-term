// 终端快捷键编辑器的数据层：草稿态、与服务器基线的对齐、增删改排序与保存。

import { useMutation } from '@tanstack/react-query';
import { updateTerminalShortcuts } from '@vibeterm/api-client';
import {
  DEFAULT_TERMINAL_SHORTCUTS,
  type TerminalShortcutAction,
  type TerminalShortcutItem,
  type TerminalShortcutSettings,
  type UpdateTerminalShortcutSettingsRequest,
} from '@vibeterm/shared';
import {
  type CapturedShortcut,
  keyEventToTerminalSequence,
  parseEscapeSequence,
} from '@vibeterm/terminal-ui';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ARROW_ROW, BOTTOM_ACTION_ROW, PAGE_ROWS } from './shortcut-keyboard-model';
import {
  type ResolvedTerminalShortcutsTarget,
  useTerminalShortcutsQuery,
} from './terminal-shortcuts-query';

export interface ShortcutDraftSnapshot {
  items: TerminalShortcutItem[];
  useIcons: boolean;
}

export function newShortcutId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sc-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

// 逐字段比较：只看这五个字段，规避对象键顺序差异（服务端规范化 vs 前端构造）造成的假阳性。
// 不用 JSON.stringify——它挂在每次击键都要重算的 dirty 路径上。
function sameShortcutItem(a: TerminalShortcutItem, b: TerminalShortcutItem): boolean {
  return (
    a.id === b.id &&
    a.type === b.type &&
    a.label === b.label &&
    (a.payload ?? null) === (b.payload ?? null) &&
    (a.action ?? null) === (b.action ?? null)
  );
}

export function sameShortcutItems(a: TerminalShortcutItem[], b: TerminalShortcutItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return other !== undefined && sameShortcutItem(item, other);
  });
}

export function isShortcutDraftDirty(
  draft: ShortcutDraftSnapshot,
  baseline: ShortcutDraftSnapshot | null
): boolean {
  if (!baseline) return false;
  return !sameShortcutItems(draft.items, baseline.items) || draft.useIcons !== baseline.useIcons;
}

/**
 * 是否采纳服务器值：未初始化必采纳；已初始化时仅当服务器相对基线有变化、且用户草稿未被编辑，
 * 既消除假 dirty、也避免用陈旧草稿盲覆盖他端更新。
 * 注意：用户正在编辑（dirty）时发生的并发更新仍可能在保存时覆盖他端，完整解决需乐观并发锁。
 */
export function shouldAdoptServerShortcuts(
  server: ShortcutDraftSnapshot,
  baseline: ShortcutDraftSnapshot | null,
  draft: ShortcutDraftSnapshot,
  deferAdopt = false
): boolean {
  if (!baseline) return true;
  if (deferAdopt) return false;
  if (!isShortcutDraftDirty(server, baseline)) return false;
  return !isShortcutDraftDirty(draft, baseline);
}

export function reorderShortcuts(
  items: TerminalShortcutItem[],
  activeId: string,
  overId: string
): TerminalShortcutItem[] {
  const from = items.findIndex((item) => item.id === activeId);
  const to = items.findIndex((item) => item.id === overId);
  if (from < 0 || to < 0 || from === to) return items;
  const next = items.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function removeShortcut(items: TerminalShortcutItem[], id: string): TerminalShortcutItem[] {
  return items.filter((item) => item.id !== id);
}

export function setShortcutLabel(
  items: TerminalShortcutItem[],
  id: string,
  label: string
): TerminalShortcutItem[] {
  return items.map((item) => (item.id === id ? { ...item, label } : item));
}

export function setShortcutPayload(
  items: TerminalShortcutItem[],
  id: string,
  payload: string
): TerminalShortcutItem[] {
  return items.map((item) => (item.id === id ? { ...item, payload } : item));
}

/** payload 为空视为无效录入，直接返回原列表；label 缺省回退到 payload。 */
export function appendSendShortcut(
  items: TerminalShortcutItem[],
  label: string,
  payload: string,
  id: string
): TerminalShortcutItem[] {
  if (!payload) return items;
  return [...items, { id, type: 'send', label: label || payload, payload }];
}

export function appendActionShortcut(
  items: TerminalShortcutItem[],
  action: TerminalShortcutAction,
  id: string
): TerminalShortcutItem[] {
  return [...items, { id, type: 'action', action, label: '' }];
}

export type ShortcutKeyboardTarget = { mode: 'add' } | { mode: 'edit'; id: string };

let encoderLabelToKey: Map<string, string> | null = null;

function getEncoderLabelToKey(): Map<string, string> {
  if (encoderLabelToKey) return encoderLabelToKey;
  const map = new Map<string, string>();
  for (const row of [...Object.values(PAGE_ROWS).flat(), ARROW_ROW, BOTTOM_ACTION_ROW]) {
    for (const { rawKey } of row.keys) {
      const base = keyEventToTerminalSequence({ key: rawKey });
      if (base && !map.has(base.label)) map.set(base.label, rawKey);
    }
  }
  encoderLabelToKey = map;
  return map;
}

export function isAutomaticShortcutLabel(label: string, payload: string | undefined): boolean {
  if (!label.trim()) return true;
  if (!payload) return false;
  if (
    (label === payload && label.length === 1) ||
    DEFAULT_TERMINAL_SHORTCUTS.some(
      (item) => item.type === 'send' && item.label === label && item.payload === payload
    )
  ) {
    return true;
  }

  const match = /^(CTRL-)?(ALT-)?(CMD-)?(SHIFT-)?(.+)$/.exec(label);
  const base = match?.[5];
  if (!match || !base) return false;

  const mapped = getEncoderLabelToKey().get(base);
  const keys = new Set<string>(mapped !== undefined ? [mapped] : []);
  if (base.length === 1) {
    keys.add(base).add(base.toLowerCase()).add(base.toUpperCase());
  }
  const mods = {
    ctrlKey: Boolean(match[1]),
    altKey: Boolean(match[2]),
    metaKey: Boolean(match[3]),
    shiftKey: Boolean(match[4]),
  };
  return [...keys].some((key) => {
    const seq = keyEventToTerminalSequence({ key, ...mods });
    return seq !== null && seq.label === label && seq.payload === payload;
  });
}

export function replaceSendShortcut(
  items: TerminalShortcutItem[],
  id: string,
  shortcut: CapturedShortcut
): TerminalShortcutItem[] {
  if (!shortcut.payload) return items;
  return items.map((item) => {
    if (item.id !== id || item.type !== 'send') return item;
    const nextLabel = isAutomaticShortcutLabel(item.label, item.payload)
      ? shortcut.label || shortcut.payload
      : item.label;
    if (nextLabel === item.label && shortcut.payload === item.payload) return item;
    return { ...item, label: nextLabel, payload: shortcut.payload };
  });
}

export function applyShortcutKeyboardConfirm(
  items: TerminalShortcutItem[],
  target: ShortcutKeyboardTarget | null,
  shortcut: CapturedShortcut,
  createId: () => string = newShortcutId
): TerminalShortcutItem[] {
  if (!target || !shortcut.payload) return items;
  if (target.mode === 'add') {
    return appendSendShortcut(items, shortcut.label, shortcut.payload, createId());
  }
  return replaceSendShortcut(items, target.id, shortcut);
}

export function defaultShortcutDraft(): ShortcutDraftSnapshot {
  return { items: DEFAULT_TERMINAL_SHORTCUTS.map((item) => ({ ...item })), useIcons: false };
}

export interface TerminalShortcutsEditorProps {
  /** 注入自定义读取；缺省读当前 runtime 指向的 gateway。 */
  loadShortcuts?: () => Promise<TerminalShortcutSettings>;
  /**
   * 注入自定义保存；可返回保存后的权威值（缺省或返回空时以提交的草稿为基线）。
   * 缺省写当前 runtime 指向的 gateway。
   */
  saveShortcuts?: (
    updates: UpdateTerminalShortcutSettingsRequest
  ) => Promise<TerminalShortcutSettings | undefined> | Promise<void>;
  /** 缓存 key；注入自定义存取时建议同时传独立 key，避免与缺省 gateway 缓存互串。 */
  queryKey?: readonly unknown[];
}

export interface ShortcutAddFormModel {
  capturing: boolean;
  setCapturing: (capturing: boolean) => void;
  onCaptureKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  advancedOpen: boolean;
  toggleAdvanced: () => void;
  manualLabel: string;
  setManualLabel: (label: string) => void;
  manualPayload: string;
  setManualPayload: (payload: string) => void;
  addManual: () => void;
}

export interface ShortcutKeyboardPickerModel {
  open: boolean;
  editing: boolean;
  openAdd: () => void;
  openEdit: (id: string) => void;
  onOpenChange: (open: boolean) => void;
  onConfirm: (shortcut: CapturedShortcut) => void;
}

export interface TerminalShortcutsEditorModel {
  /** 基线已建立（首次数据到手）；错误/加载占位只在未就绪时展示。 */
  ready: boolean;
  isLoading: boolean;
  isError: boolean;
  retry: () => void;
  items: TerminalShortcutItem[];
  useIcons: boolean;
  setUseIcons: (useIcons: boolean) => void;
  dirty: boolean;
  isSaving: boolean;
  save: () => void;
  reset: () => void;
  updateLabel: (id: string, label: string) => void;
  updatePayload: (id: string, payload: string) => void;
  removeItem: (id: string) => void;
  reorder: (activeId: string, overId: string) => void;
  addAction: (action: TerminalShortcutAction) => void;
  addForm: ShortcutAddFormModel;
  keyboardPicker: ShortcutKeyboardPickerModel;
}

interface ShortcutDraftState extends ShortcutDraftSnapshot {
  setItems: (updater: (prev: TerminalShortcutItem[]) => TerminalShortcutItem[]) => void;
  setUseIcons: (useIcons: boolean) => void;
  baseline: ShortcutDraftSnapshot | null;
  dirty: boolean;
  adopt: (next: ShortcutDraftSnapshot) => void;
}

function useShortcutDraft(
  data: TerminalShortcutSettings | undefined,
  deferAdopt: boolean
): ShortcutDraftState {
  const [items, setItems] = useState<TerminalShortcutItem[]>([]);
  const [useIcons, setUseIcons] = useState(false);
  const [baseline, setBaseline] = useState<ShortcutDraftSnapshot | null>(null);

  const adopt = useCallback((next: ShortcutDraftSnapshot) => {
    setItems(next.items);
    setUseIcons(next.useIcons);
    setBaseline({ items: next.items, useIcons: next.useIcons });
  }, []);

  // 草稿只在采纳判定里被读到：用 ref 传给 effect，避免每次击键都重跑一遍采纳逻辑。
  const draftRef = useRef<ShortcutDraftSnapshot>({ items, useIcons });
  draftRef.current = { items, useIcons };

  // 初始化，以及当用户未编辑且未打开选择器时跟随服务器最新值（其它端保存触发的后台 refetch）。
  useEffect(() => {
    if (!data) return;
    const server: ShortcutDraftSnapshot = { items: data.items, useIcons: data.useIcons };
    if (shouldAdoptServerShortcuts(server, baseline, draftRef.current, deferAdopt)) {
      adopt(server);
    }
  }, [data, baseline, adopt, deferAdopt]);

  const dirty = useMemo(
    () => isShortcutDraftDirty({ items, useIcons }, baseline),
    [items, useIcons, baseline]
  );

  return { items, setItems, useIcons, setUseIcons, baseline, dirty, adopt };
}

interface SaveMutationParams {
  adopt: (next: ShortcutDraftSnapshot) => void;
  target: ResolvedTerminalShortcutsTarget;
  shortcutsQueryKey: readonly unknown[];
  loadShortcuts?: TerminalShortcutsEditorProps['loadShortcuts'];
  saveShortcuts?: TerminalShortcutsEditorProps['saveShortcuts'];
}

function useShortcutSaveMutation({
  adopt,
  target: { apiClient, queryClient, isShareViewer },
  shortcutsQueryKey,
  loadShortcuts,
  saveShortcuts,
}: SaveMutationParams) {
  const { t } = useTranslation();
  const shouldReconcile = !saveShortcuts && !loadShortcuts && !isShareViewer;

  return useMutation(
    {
      mutationFn: async (
        updates: UpdateTerminalShortcutSettingsRequest
      ): Promise<TerminalShortcutSettings> => {
        if (!saveShortcuts) {
          if (isShareViewer) {
            throw new Error(t('settings.terminal.shortcuts.saveFailed'));
          }
          return updateTerminalShortcuts(updates, apiClient);
        }
        const saved = (await saveShortcuts(updates)) as TerminalShortcutSettings | undefined;
        return saved ?? { ...updates, updatedAt: new Date().toISOString() };
      },
      onSuccess: async (saved) => {
        await queryClient.cancelQueries({ queryKey: shortcutsQueryKey, exact: true });
        queryClient.setQueryData(shortcutsQueryKey, saved);
        adopt({ items: saved.items, useIcons: saved.useIcons });
        if (shouldReconcile) {
          void queryClient.invalidateQueries({ queryKey: shortcutsQueryKey, exact: true });
        }
        toast.success(t('settings.terminal.shortcuts.saved'));
      },
      onError: (err) => {
        toast.error(
          err instanceof Error ? err.message : t('settings.terminal.shortcuts.saveFailed')
        );
      },
    },
    queryClient
  );
}

function useShortcutAddForm(
  addSend: (label: string, payload: string) => void
): ShortcutAddFormModel {
  const [capturing, setCapturing] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [manualLabel, setManualLabel] = useState('');
  const [manualPayload, setManualPayload] = useState('');

  const onCaptureKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const seq = keyEventToTerminalSequence({
      key: event.key,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    });
    if (!seq) return;
    addSend(seq.label, seq.payload);
    setCapturing(false);
  };

  const addManual = () => {
    const payload = parseEscapeSequence(manualPayload);
    if (!payload) return;
    addSend(manualLabel.trim(), payload);
    setManualLabel('');
    setManualPayload('');
  };

  return {
    capturing,
    setCapturing,
    onCaptureKeyDown,
    advancedOpen,
    toggleAdvanced: () => setAdvancedOpen((open) => !open),
    manualLabel,
    setManualLabel,
    manualPayload,
    setManualPayload,
    addManual,
  };
}

export function useTerminalShortcutsEditor({
  loadShortcuts,
  saveShortcuts,
  queryKey,
}: TerminalShortcutsEditorProps = {}): TerminalShortcutsEditorModel {
  const { target, shortcutsQueryKey, enabled, query } = useTerminalShortcutsQuery({
    loadShortcuts,
    queryKey,
    useAmbientFallback: Boolean(loadShortcuts || saveShortcuts || queryKey),
  });
  const [keyboardTarget, setKeyboardTarget] = useState<ShortcutKeyboardTarget | null>(null);
  const pickerOpen = keyboardTarget !== null;
  const { items, setItems, useIcons, setUseIcons, baseline, dirty, adopt } = useShortcutDraft(
    query.data,
    pickerOpen
  );
  const mutation = useShortcutSaveMutation({
    adopt,
    target,
    shortcutsQueryKey,
    loadShortcuts,
    saveShortcuts,
  });
  const addForm = useShortcutAddForm((label, payload) =>
    setItems((prev) => appendSendShortcut(prev, label, payload, newShortcutId()))
  );

  return {
    ready: baseline !== null,
    isLoading: query.isLoading,
    isError: query.isError,
    retry: () => {
      if (enabled) {
        void query.refetch();
      }
    },
    items,
    useIcons,
    setUseIcons,
    dirty,
    isSaving: mutation.isPending,
    save: () => mutation.mutate({ items, useIcons }),
    reset: () => {
      const next = defaultShortcutDraft();
      setKeyboardTarget(null);
      setItems(() => next.items);
      setUseIcons(next.useIcons);
    },
    updateLabel: (id, label) => setItems((prev) => setShortcutLabel(prev, id, label)),
    updatePayload: (id, payload) => setItems((prev) => setShortcutPayload(prev, id, payload)),
    removeItem: (id) => {
      setKeyboardTarget((prev) => (prev?.mode === 'edit' && prev.id === id ? null : prev));
      setItems((prev) => removeShortcut(prev, id));
    },
    reorder: (activeId, overId) => setItems((prev) => reorderShortcuts(prev, activeId, overId)),
    addAction: (action) => setItems((prev) => appendActionShortcut(prev, action, newShortcutId())),
    addForm,
    keyboardPicker: {
      open: pickerOpen,
      editing: keyboardTarget?.mode === 'edit',
      openAdd: () => setKeyboardTarget({ mode: 'add' }),
      openEdit: (id) => setKeyboardTarget({ mode: 'edit', id }),
      onOpenChange: (open) => {
        if (!open) setKeyboardTarget(null);
      },
      onConfirm: (shortcut) => {
        if (!keyboardTarget) return;
        setKeyboardTarget(null);
        setItems((prev) => applyShortcutKeyboardConfirm(prev, keyboardTarget, shortcut));
      },
    },
  };
}
