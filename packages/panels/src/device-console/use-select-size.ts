// select 下发时携带的尺寸换算：分屏按整个终端区域、移动端不带、否则取本地终端尺寸并回落到快照。

import type { TmuxWindow } from '@vibeterm/shared';
import type { TerminalRef, TerminalSizeSnapshot } from '@vibeterm/terminal-ui';
import { type RefObject, useCallback } from 'react';
import { resolveSnapshotSelectSize, resolveSplitSelectSize } from './pane-selection-rules';
import type { PaneSelectionRefs } from './use-pane-selection-state';

export type GetSelectSize = (
  windowId?: string,
  paneId?: string
) => TerminalSizeSnapshot | undefined;

export function useSelectSize({
  windows,
  terminalRef,
  terminalContainerRef,
  refs,
}: {
  windows?: readonly TmuxWindow[];
  terminalRef: RefObject<TerminalRef | null>;
  terminalContainerRef: RefObject<HTMLDivElement | null>;
  refs: PaneSelectionRefs;
}): GetSelectSize {
  const { isMobileRef, isSplitViewRef } = refs;

  return useCallback(
    (targetWindowId?: string, targetPaneId?: string) => {
      const terminal = terminalRef.current;

      if (isSplitViewRef.current) {
        return resolveSplitSelectSize(
          terminalContainerRef.current?.getBoundingClientRect(),
          terminal?.getCellSize()
        );
      }

      // 移动端不携带 select 尺寸：整窗尺寸由 stacked layout（多 pane）或
      // Terminal ResizeObserver 的 sync 路径（单 pane）异步驱动，
      // select 只负责切焦点 + 拉 history，不主动 resize
      if (isMobileRef.current) return undefined;

      const terminalSize =
        terminal?.calculateSizeFromContainer() ?? terminal?.getSize() ?? undefined;
      if (terminalSize) {
        return terminalSize;
      }

      return resolveSnapshotSelectSize({
        windows,
        windowId: targetWindowId,
        paneId: targetPaneId,
      });
    },
    [isMobileRef, isSplitViewRef, terminalContainerRef, terminalRef, windows]
  );
}
