import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ApiClient,
  fetchTerminalShortcuts,
  terminalShortcutsQueryKey,
} from '@vibeterm/api-client';
import type { TerminalShortcutSettings } from '@vibeterm/shared';
import { useRuntime } from '@vibeterm/stores/react';
import { useContext } from 'react';
import { SETTINGS_STALE_MS } from './settings-query';
import { TerminalShortcutsScopeContext } from './terminal-shortcuts-scope';

export interface ResolvedTerminalShortcutsTarget {
  apiClient: ApiClient;
  queryClient: QueryClient;
  isShareViewer: boolean;
}

export interface TerminalShortcutsQueryOptions {
  loadShortcuts?: () => Promise<TerminalShortcutSettings>;
  queryKey?: readonly unknown[];
  staleTime?: number;
  useAmbientFallback?: boolean;
}

export function useTerminalShortcutsTarget(
  useAmbientFallback = false
): ResolvedTerminalShortcutsTarget {
  const runtime = useRuntime();
  const scope = useContext(TerminalShortcutsScopeContext);
  const isShareViewer = runtime.features.shareViewer;
  const activeScope = isShareViewer || useAmbientFallback ? null : scope;
  const queryClient = useQueryClient(activeScope?.queryClient);
  const apiClient = activeScope?.apiClient ?? runtime.apiClient;
  return { apiClient, queryClient, isShareViewer };
}

export function useTerminalShortcutsQuery({
  loadShortcuts,
  queryKey,
  staleTime = SETTINGS_STALE_MS,
  useAmbientFallback = false,
}: TerminalShortcutsQueryOptions = {}) {
  const target = useTerminalShortcutsTarget(useAmbientFallback);
  const shortcutsQueryKey = queryKey ?? terminalShortcutsQueryKey;
  const enabled = Boolean(loadShortcuts) || !target.isShareViewer;
  const query = useQuery(
    {
      queryKey: shortcutsQueryKey,
      queryFn: () => (loadShortcuts ? loadShortcuts() : fetchTerminalShortcuts(target.apiClient)),
      staleTime,
      enabled,
    },
    target.queryClient
  );
  return { target, shortcutsQueryKey, enabled, query };
}
