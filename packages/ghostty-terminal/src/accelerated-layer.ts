import type { CellStyleResolver } from './canvas-cell-style';
import type { LayerSurfaceSize } from './canvas-layer-surface';
import type { MainLayerMetrics } from './canvas-main-layer';
import type { GhosttyRenderRow, GhosttyRenderSnapshotMeta } from './types';

/**
 * GPU 主层（WebGL2 实例化 + 字形图集）。只替换主画布；选区 / 光标 / 链接 / 预测层仍是 2D canvas。
 * paint 返回 false 表示本帧无法完成（图集反复溢出），调用方改走 Canvas 2D 路径。
 */
export interface AcceleratedMainLayer {
  readonly canvas: HTMLCanvasElement;
  resize(size: LayerSurfaceSize, metrics: MainLayerMetrics): void;
  paint(rows: readonly GhosttyRenderRow[], colors: GhosttyRenderSnapshotMeta['colors']): boolean;
  dispose(): void;
}

export type AcceleratedLayerOptions = {
  screenElement: HTMLElement;
  /** GPU 画布插在它之前，保持与 2D 主画布相同的层序。 */
  before: HTMLElement;
  fontFamily: string;
  cellStyle: CellStyleResolver;
  /** 上下文丢失：调用方回退 Canvas 2D 并整屏重画。 */
  onLost(): void;
  /** 字体到达等外部变化使已画内容过期：请求一次整屏重画。 */
  requestRepaint(): void;
};

export type AcceleratedLayerFactory = (
  options: AcceleratedLayerOptions
) => AcceleratedMainLayer | null;
export type AcceleratedLayerLoader = () => Promise<AcceleratedLayerFactory | null>;

// 同一页面里反复丢上下文（驱动问题、超出浏览器的活动上下文上限）后不再尝试 GPU 路径。
const MAX_CONTEXT_LOSSES = 3;
let contextLosses = 0;
let factoryPromise: Promise<AcceleratedLayerFactory | null> | null = null;

export function noteAcceleratedContextLoss(): void {
  contextLosses += 1;
}

export function acceleratedLayerAvailable(): boolean {
  return (
    contextLosses < MAX_CONTEXT_LOSSES &&
    typeof globalThis.WebGL2RenderingContext === 'function' &&
    typeof document !== 'undefined'
  );
}

// GPU 渲染器单独成 chunk：首帧先由 Canvas 2D 画出，模块到达后再切换，不阻塞首屏。
export const loadAcceleratedLayer: AcceleratedLayerLoader = () => {
  if (!acceleratedLayerAvailable()) {
    return Promise.resolve(null);
  }
  factoryPromise ??= import('./webgl-renderer').then(
    (module) => module.createWebGlMainLayer,
    () => null
  );
  return factoryPromise.then((factory) => (acceleratedLayerAvailable() ? factory : null));
};

export type AcceleratedSlotHost = {
  layerOptions(): Omit<AcceleratedLayerOptions, 'onLost' | 'requestRepaint'>;
  /** GPU 层接管：2D 主画布让位。 */
  onActivated(): void;
  /** 回到 2D：2D 主画布恢复。 */
  onDeactivated(): void;
  repaint(): void;
};

/**
 * GPU 主层的生命周期：异步加载 → 启用；挂起时归还上下文、恢复时同步重建；
 * 上下文丢失或本帧画不出则永久回到 Canvas 2D。
 */
export class AcceleratedSlot {
  layer: AcceleratedMainLayer | null = null;
  private factory: AcceleratedLayerFactory | null = null;
  private suspended = false;
  private disposed = false;

  constructor(
    loader: AcceleratedLayerLoader | null,
    private readonly host: AcceleratedSlotHost
  ) {
    void loader?.().then((factory) => {
      if (!factory || this.disposed) {
        return;
      }
      this.factory = factory;
      if (!this.suspended && this.activate()) {
        this.host.repaint();
      }
    });
  }

  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended || this.disposed) {
      return;
    }
    this.suspended = suspended;
    if (suspended) {
      this.release();
    } else {
      this.activate();
    }
  }

  // 图集反复溢出说明当前内容不适合 GPU 路径（如逐字真彩渐变），与上下文丢失一样不再重试。
  abandon(repaint: boolean): void {
    this.factory = null;
    if (!this.layer) {
      return;
    }
    this.release();
    if (repaint) {
      this.host.repaint();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.factory = null;
    this.release();
  }

  private activate(): boolean {
    const factory = this.factory;
    if (!factory || this.layer) {
      return false;
    }
    const layer = factory({
      ...this.host.layerOptions(),
      onLost: () => {
        noteAcceleratedContextLoss();
        this.abandon(true);
      },
      requestRepaint: () => this.host.repaint(),
    });
    if (!layer) {
      this.factory = null;
      return false;
    }
    this.layer = layer;
    this.host.onActivated();
    return true;
  }

  private release(): void {
    if (!this.layer) {
      return;
    }
    this.layer.dispose();
    this.layer = null;
    this.host.onDeactivated();
  }
}
