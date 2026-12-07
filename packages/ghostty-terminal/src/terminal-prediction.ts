import type { GhosttyBindings } from './ghostty-wasm';
import { GraphemeWidthProbe } from './grapheme-width';
import { GHOSTTY_MODE_ALT_SCREEN_LEGACY } from './terminal-constants';
import type { TerminalInputBridge } from './terminal-input-bridge';
import type { RenderSnapshot, TerminalRenderCoordinator } from './terminal-render-coordinator';
import type {
  GhosttyRenderCell,
  GhosttyRenderCursor,
  GhosttyRenderRow,
  PredictionCell,
  PredictionFrame,
  PredictionOverlay,
  TerminalPredictionHost,
} from './types';

export type PredictionModeState = {
  altScreen: boolean;
  mouseReporting: boolean;
};

export type PredictionHostDeps = {
  modes(): PredictionModeState;
  applyOverlay(overlay: PredictionOverlay | null): void;
  textWidth(text: string): 1 | 2;
};

export type PredictionRenderInput = {
  cols: number;
  rows: number;
  viewportTop: number;
  viewportAtBottom: boolean;
  synchronizedOutput: boolean;
  cursor: GhosttyRenderCursor | null;
  lines: readonly GhosttyRenderRow[];
};

export function readPredictionCell(
  lines: readonly GhosttyRenderRow[],
  cols: number,
  row: number,
  col: number
): PredictionCell | null {
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || col >= cols) {
    return null;
  }

  const cell = lines[row]?.cells[col];
  if (!cell) {
    return null;
  }
  if (cell.widthKind === 'spacer-tail' || cell.widthKind === 'spacer-head') {
    return { text: '', wide: false };
  }

  return { text: cell.text || ' ', wide: cell.widthKind === 'wide' };
}

function isInverseAt(cells: readonly GhosttyRenderCell[], col: number): boolean {
  const cell = cells[col];
  if (!cell || cell.widthKind === 'spacer-head') return false;
  if (cell.widthKind === 'spacer-tail') return cells[col - 1]?.style.inverse === true;
  return cell.style.inverse;
}

// 应用自绘光标（Ink / ratatui 输入框）：整个视口里唯一一个左右都不反色的单字反色格。
// 没有或多于一个（菜单高亮、选区、状态栏）都返回 null，交由调用方不预测。
export function findAppCursor(
  lines: readonly GhosttyRenderRow[],
  cols: number
): { row: number; col: number } | null {
  let found: { row: number; col: number } | null = null;
  for (let row = 0; row < lines.length; row += 1) {
    const cells = lines[row]?.cells;
    if (!cells) continue;
    const end = Math.min(cells.length, cols);
    for (let col = 0; col < end; col += 1) {
      const cell = cells[col];
      if (!cell.style.inverse) continue;
      if (cell.widthKind === 'spacer-tail' || cell.widthKind === 'spacer-head') continue;
      const next = col + (cell.widthKind === 'wide' ? 2 : 1);
      if (isInverseAt(cells, col - 1) || isInverseAt(cells, next)) continue;
      if (found) return null;
      found = { row, col };
    }
  }
  return found;
}

// 预测宿主：控制器在每次渲染完成时把「这一帧」的引用交进来（noteRender 只存引用，不分配），
// 帧对象在有订阅者或被 frame() 取用时才构造；格子读取走 cellAt 按需访问渲染行，
// 模式位（alt screen / 鼠标上报）首次读取时才查内核，且复用输入桥的按代缓存；
// 同步输出按渲染那一刻的状态记录，之后到达的 BSU 不影响已出的帧。
// generation 在 reset / resize 时递增，并随下一帧发布：帧内数据与代号始终属于同一次渲染。
export class TerminalPredictionHostImpl implements TerminalPredictionHost {
  private readonly listeners = new Set<(frame: PredictionFrame) => void>();
  private generation = 0;
  private renderedGeneration = 0;
  private cols = 0;
  private rows = 0;
  private viewportTop = 0;
  private viewportAtBottom = true;
  private synchronizedOutput = false;
  private cursor: GhosttyRenderCursor | null = null;
  private lines: readonly GhosttyRenderRow[] = [];
  private cachedFrame: PredictionFrame | null = null;

  constructor(private readonly deps: PredictionHostDeps) {}

  setOverlay(overlay: PredictionOverlay | null): void {
    this.deps.applyOverlay(overlay);
  }

  onFrame(callback: (frame: PredictionFrame) => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  frame(): PredictionFrame | null {
    if (this.cachedFrame) {
      return this.cachedFrame;
    }
    if (!this.cursor) {
      return null;
    }

    this.cachedFrame = this.buildFrame(this.cursor);
    return this.cachedFrame;
  }

  textWidth(text: string): 1 | 2 {
    return this.deps.textWidth(text);
  }

  invalidate(): void {
    this.generation += 1;
  }

  noteRender(input: PredictionRenderInput): void {
    this.cols = input.cols;
    this.rows = input.rows;
    this.viewportTop = input.viewportTop;
    this.viewportAtBottom = input.viewportAtBottom;
    this.synchronizedOutput = input.synchronizedOutput;
    this.cursor = input.cursor;
    this.lines = input.lines;
    this.renderedGeneration = this.generation;
    this.cachedFrame = null;
    if (this.listeners.size === 0) {
      return;
    }

    const frame = this.frame();
    if (!frame) {
      return;
    }
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(frame);
      } catch (error) {
        console.error('[prediction] onFrame listener failed', error);
      }
    }
  }

  dispose(): void {
    this.listeners.clear();
    this.cachedFrame = null;
    this.cursor = null;
    this.lines = [];
  }

  private buildFrame(cursor: GhosttyRenderCursor): PredictionFrame {
    const { cols, rows, lines, deps } = this;
    let modes: PredictionModeState | null = null;
    const readModes = (): PredictionModeState => {
      modes ??= deps.modes();
      return modes;
    };
    const visible = cursor.visible && cursor.x !== null && cursor.y !== null;
    let appCursor: { row: number; col: number } | null | undefined;

    return {
      cols,
      rows,
      cursor: {
        row: cursor.y ?? 0,
        col: cursor.x ?? 0,
        visible,
        passwordInput: cursor.passwordInput,
      },
      get altScreen() {
        return readModes().altScreen;
      },
      get mouseReporting() {
        return readModes().mouseReporting;
      },
      synchronizedOutput: this.synchronizedOutput,
      get appCursor() {
        if (visible) return null;
        if (appCursor === undefined) appCursor = findAppCursor(lines, cols);
        return appCursor;
      },
      viewportAtBottom: this.viewportAtBottom,
      viewportTop: this.viewportTop,
      generation: this.renderedGeneration,
      cellAt: (row, col) => readPredictionCell(lines, cols, row, col),
    };
  }
}

// 路由判定只看 1047/1049（滚轮行为不变）；预测回显额外计入旧式 DECSET 47。内核不认 47 时按未开处理。
function isAnyAltScreenActive(input: TerminalInputBridge): boolean {
  if (input.isAltScreenActive()) {
    return true;
  }
  try {
    return input.isModeEnabled(GHOSTTY_MODE_ALT_SCREEN_LEGACY);
  } catch {
    return false;
  }
}

// 控制器侧的预测接线：宿主 + 宽度探针的生命周期，渲染完成 / reset / resize 的钩子都收在这里。
export class TerminalPrediction {
  readonly host: TerminalPredictionHostImpl;
  private readonly widthProbe: GraphemeWidthProbe;
  private disposed = false;

  constructor(
    bindings: GhosttyBindings,
    private readonly input: TerminalInputBridge,
    private readonly coordinator: TerminalRenderCoordinator
  ) {
    this.widthProbe = new GraphemeWidthProbe(bindings);
    this.host = new TerminalPredictionHostImpl({
      modes: () => ({
        altScreen: isAnyAltScreenActive(input),
        mouseReporting: input.routingState().mouseReporting,
      }),
      applyOverlay: (overlay) => {
        if (!this.disposed) {
          this.coordinator.predictionTarget?.setPredictionOverlay(overlay);
        }
      },
      textWidth: (text) => this.widthProbe.width(text),
    });
  }

  noteRender({ cols, rows, scrollbar }: RenderSnapshot): void {
    this.host.noteRender({
      cols,
      rows,
      viewportTop: scrollbar.offset,
      viewportAtBottom: scrollbar.offset >= Math.max(0, scrollbar.total - scrollbar.len),
      synchronizedOutput: this.input.isSynchronizedOutputActive(),
      cursor: this.coordinator.cursor,
      lines: this.coordinator.lastRenderedRows,
    });
  }

  // reset / resize 让此前的绝对坐标全部失效：代号递增（随下一帧发布），已落笔的 overlay 立即擦掉。
  invalidate(): void {
    this.host.invalidate();
    this.host.setOverlay(null);
  }

  dispose(): void {
    this.disposed = true;
    this.host.dispose();
    this.widthProbe.dispose();
  }
}
