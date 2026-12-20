import type { QueryClient } from '@tanstack/react-query';
import type { ApiClient } from '@vibeterm/api-client';
import { createContext } from 'react';

export interface TerminalShortcutsScope {
  apiClient: ApiClient;
  queryClient: QueryClient;
}

export const TerminalShortcutsScopeContext = createContext<TerminalShortcutsScope | null>(null);
