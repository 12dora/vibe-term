// 真实 wasm 下模拟 Claude Code 的重绘节奏（tmux 内无 DEC 2026）：链接行行首 ● 闪烁、
// 链接后的计时器每秒变化。已画的下划线必须逐帧保持，只有链接自身文字变了才去掉那一段。
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { getGhosttyBindings } from './ghostty-wasm';
import { createRenderState, disposeRenderStateResources } from './render-state';
import type { LinkUnderlineSegment } from './terminal-links';
import { TerminalRenderCoordinator } from './terminal-render-coordinator';

const COLS = 80;
const ROWS = 6;
const TOOL_LINE = '● Bash(sleep 20 && echo done-https://example.com/after)';
const OUTPUT_LINE = (seconds: number) => `  ⎿  $ echo https://example.com/docs (${seconds}s)`;
const TIMER_LINE = (seconds: number) => `  ⎿  Running… (${seconds}s)`;

let previousRaf: typeof globalThis.requestAnimationFrame;
let previousCancelRaf: typeof globalThis.cancelAnimationFrame;
beforeEach(() => {
  previousRaf = globalThis.requestAnimationFrame;
  previousCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (() => 1) as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof globalThis.cancelAnimationFrame;
});
afterEach(() => {
  globalThis.requestAnimationFrame = previousRaf;
  globalThis.cancelAnimationFrame = previousCancelRaf;
});

async function createHarness(data: string) {
  const bindings = await getGhosttyBindings();
  const terminal = bindings.createTerminal(COLS, ROWS, 200);
  const renderState = createRenderState(bindings);
  const drawn: LinkUnderlineSegment[][] = [];
  const counts = { cleared: 0 };
  let onSnapshot = (): void => {};
  bindings.writeVt(terminal, data);
  const coordinator = new TerminalRenderCoordinator(bindings, terminal, renderState, {
    cellDimensions: () => ({ width: 8, height: 16 }),
    screenBounds: () => ({ left: 0, top: 0 }),
    viewportCols: () => COLS,
    viewportRows: () => ROWS,
    selectionRects: () => [],
    selectionText: () => null,
    selectionColor: () => 'rgba(0,0,0,0)',
    fileLinkContext: () => null,
    onSnapshot: () => onSnapshot(),
    onSelectionText: () => {},
  });
  coordinator.attach({
    kind: 'fake',
    render: () => {},
    drawSelectionOnly: () => {},
    drawLinkUnderlines: (segments: LinkUnderlineSegment[]) => drawn.push(segments),
    clearLinkUnderlines: () => {
      counts.cleared += 1;
    },
    commitCursor: () => {},
    dispose: () => {},
  } as unknown as Parameters<TerminalRenderCoordinator['attach']>[0]);
  const probe = coordinator as unknown as {
    viewportOffset: number;
    linkOverlay: { update(offset: number): void; tracker: { size: number } };
  };
  counts.cleared = 0;

  return {
    coordinator,
    drawn,
    counts,
    write: (chunk: string) => {
      bindings.writeVt(terminal, chunk);
      coordinator.noteOutput();
      coordinator.renderNow();
    },
    updateOverlay: () => probe.linkOverlay.update(probe.viewportOffset),
    trackedSegments: () => probe.linkOverlay.tracker.size,
    setOnSnapshot: (callback: () => void) => {
      onSnapshot = callback;
    },
    dispose: () => {
      coordinator.cancelPending();
      coordinator.cancelLinkOverlay();
      coordinator.dispose();
      disposeRenderStateResources(renderState);
      bindings.freeTerminal(terminal);
    },
  };
}

function sorted(segments: readonly LinkUnderlineSegment[]): LinkUnderlineSegment[] {
  return [...segments].sort((a, b) => a.row - b.row || a.startCol - b.startCol);
}

describe('TUI 重绘期间链接下划线稳定', () => {
  test('行首 ● 闪烁与计时器变化不清不重画；改写 URL 本身只去掉那一段', async () => {
    const harness = await createHarness(`${TOOL_LINE}\r\n${OUTPUT_LINE(1)}\r\n${TIMER_LINE(1)}`);
    try {
      harness.coordinator.renderNow();
      harness.updateOverlay();
      expect(harness.drawn).toHaveLength(1);
      const initial = sorted(harness.drawn[0] ?? []);
      expect(initial.map((segment) => segment.row)).toEqual([0, 1]);

      for (let tick = 2; tick <= 12; tick += 1) {
        const bullet = tick % 2 === 0 ? ' ' : '●';
        harness.write(`\x1b[1;1H${bullet}\r`);
        harness.write(`\x1b[2;1H\x1b[2K${OUTPUT_LINE(tick)}`);
        harness.write(`\x1b[3;1H\x1b[2K${TIMER_LINE(tick)}\x1b[3;1H`);
        expect(harness.counts.cleared).toBe(0);
        expect(harness.drawn).toHaveLength(1);
      }

      const toolLink = initial[0];
      if (!toolLink) {
        throw new Error('tool line link missing');
      }
      harness.write(`\x1b[1;${toolLink.startCol + 9}Hz\x1b[3;1H`);
      expect(harness.counts.cleared).toBe(0);
      expect(harness.drawn).toHaveLength(2);
      expect(sorted(harness.drawn[1] ?? [])).toEqual(initial.slice(1));
    } finally {
      harness.dispose();
    }
  });

  test('输出把链接行推进回滚区：段随内容上移，不清层', async () => {
    const harness = await createHarness(`${TOOL_LINE}\r\n${OUTPUT_LINE(1)}\r\n\r\n\r\n\r\nlast`);
    try {
      harness.coordinator.renderNow();
      harness.updateOverlay();
      const initial = sorted(harness.drawn.at(-1) ?? []);
      expect(initial).toHaveLength(2);

      harness.write('\r\nmore');
      expect(harness.counts.cleared).toBe(0);
      const shifted = initial.map((segment) => ({ ...segment, row: segment.row - 1 }));
      expect(sorted(harness.drawn.at(-1) ?? [])).toEqual(shifted.filter((s) => s.row >= 0));
    } finally {
      harness.dispose();
    }
  });

  test('onSnapshot 里同步挂起（隐藏保活面板）后恢复：已失效的下划线不残留', async () => {
    const harness = await createHarness(`${TOOL_LINE}\r\n${OUTPUT_LINE(1)}`);
    try {
      harness.coordinator.renderNow();
      harness.updateOverlay();
      expect(harness.trackedSegments()).toBe(2);

      harness.setOnSnapshot(() => harness.coordinator.setRenderSuspended(true));
      harness.write('\x1b[1;1H\x1b[2Kplain text only');
      expect(harness.counts.cleared).toBe(1);
      expect(harness.trackedSegments()).toBe(0);

      harness.setOnSnapshot(() => {});
      harness.coordinator.setRenderSuspended(false);
      expect(harness.trackedSegments()).toBe(0);
      expect(harness.drawn).toHaveLength(1);
    } finally {
      harness.dispose();
    }
  });

  test('alt screen 整屏上移一行：OSC 8 段按同 URI 当帧搬到新行，URI 不同则丢弃', async () => {
    const docs = (uri: string) => `see \x1b]8;;${uri}\x1b\\Docs Label\x1b]8;;\x1b\\ end`;
    const harness = await createHarness(
      `\x1b[?1049h\x1b[Htop\r\n${docs('https://example.com/docs')}\r\nbottom`
    );
    try {
      harness.coordinator.renderNow();
      harness.updateOverlay();
      const segment = { row: 1, startCol: 4, endCol: 13 };
      expect(harness.drawn.at(-1)).toEqual([segment]);

      harness.write(
        `\x1b[1;1H\x1b[2K${docs('https://example.com/docs')}\x1b[2;1H\x1b[2Kbottom\x1b[3;1H\x1b[2K`
      );
      expect(harness.counts.cleared).toBe(0);
      expect(harness.drawn.at(-1)).toEqual([{ ...segment, row: 0 }]);

      harness.write(
        `\x1b[1;1H\x1b[2Kbottom\x1b[2;1H\x1b[2K${docs('javascript:alert(1)')}\x1b[3;1H`
      );
      expect(harness.counts.cleared).toBe(1);
    } finally {
      harness.dispose();
    }
  });
});
