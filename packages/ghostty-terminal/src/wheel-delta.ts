import type { AlternateMouseCell } from './terminal-pointer-shared';
import type { GhosttyViewportGesture } from './types';
export const WHEEL_DELTA_MODE_PIXEL = 0;
export const WHEEL_DELTA_MODE_LINE = 1;
export const WHEEL_DELTA_MODE_PAGE = 2;

export type WheelAccumulator = { pixels: number };

export type ConsumeWheelDeltaInput = {
  delta: number;
  cellSize: number;
  deltaMode: number | undefined;
  viewportUnits: number;
  accumulator: WheelAccumulator;
};

export function createWheelAccumulator(): WheelAccumulator {
  return { pixels: 0 };
}

export function roundAwayFromZero(value: number): number {
  return value > 0 ? Math.ceil(value) : Math.floor(value);
}

export function resolveWheelAxes(
  deltaX: number,
  deltaY: number
): { deltaX: number; deltaY: number } {
  if (deltaX === 0 || deltaY === 0) {
    return { deltaX, deltaY };
  }
  return Math.abs(deltaY) >= Math.abs(deltaX) ? { deltaX: 0, deltaY } : { deltaX, deltaY: 0 };
}

function truncateTowardZero(value: number): number {
  return value > 0 ? Math.floor(value) : Math.ceil(value);
}

// 三种 deltaMode 统一换算成「格数」：行/页模式是整格语义，直接向外取整并丢弃像素余量；
// 像素模式按 cellSize 累积，只消费整格、余量留给下一次事件，避免高分辨率触控板半格丢失。
export function consumeWheelDelta(input: ConsumeWheelDeltaInput): number {
  const { delta, cellSize, deltaMode, viewportUnits, accumulator } = input;

  if (deltaMode === WHEEL_DELTA_MODE_LINE) {
    accumulator.pixels = 0;
    return roundAwayFromZero(delta);
  }

  if (deltaMode === WHEEL_DELTA_MODE_PAGE) {
    accumulator.pixels = 0;
    return roundAwayFromZero(delta * Math.max(1, viewportUnits));
  }

  accumulator.pixels += delta;
  const units = truncateTowardZero(accumulator.pixels / cellSize);
  if (units !== 0) {
    accumulator.pixels -= units * cellSize;
  }
  return units;
}

export class WheelGestureState {
  readonly x = createWheelAccumulator();
  readonly y = createWheelAccumulator();
  private route: 'report' | 'local' | 'alternate' | null = null;

  reset(): void {
    this.x.pixels = this.y.pixels = 0;
    this.route = null;
  }

  units(
    gesture: GhosttyViewportGesture,
    delta: number,
    cellSize: number,
    viewportUnits: number,
    accumulator: WheelAccumulator
  ): number {
    if (gesture.source !== 'wheel') return roundAwayFromZero(delta / cellSize);
    return consumeWheelDelta({
      delta,
      cellSize,
      viewportUnits,
      accumulator,
      deltaMode: gesture.deltaMode,
    });
  }

  axes(
    gesture: GhosttyViewportGesture,
    route: 'report' | 'local' | 'alternate'
  ): { deltaX: number; deltaY: number } {
    if (this.route !== null && this.route !== route) {
      this.reset();
    }
    this.route = route;

    const rawDeltaX = gesture.deltaX ?? 0;
    if (gesture.source !== 'wheel') {
      return { deltaX: rawDeltaX, deltaY: gesture.deltaY };
    }

    return resolveWheelAxes(rawDeltaX, gesture.deltaY);
  }
}

export function horizontalWheelPixels(
  gesture: GhosttyViewportGesture,
  width: number,
  cols: number
): number {
  const axes = resolveWheelAxes(gesture.deltaX ?? 0, gesture.deltaY);
  const raw = axes.deltaX || (gesture.shiftKey ? axes.deltaY : 0);
  if (gesture.deltaMode === WHEEL_DELTA_MODE_LINE) return raw * Math.max(1, width);
  if (gesture.deltaMode === WHEEL_DELTA_MODE_PAGE)
    return raw * Math.max(1, cols * Math.max(1, width));
  return raw;
}

export function alternateWheelReport(
  lines: number,
  rows: number,
  cell: AlternateMouseCell
): string {
  const count = Math.min(Math.abs(lines), Math.max(0, rows));
  if (count === 0) return '';
  const button = lines < 0 ? 64 : 65;
  return `\x1b[<${button};${cell.col};${cell.row}M`.repeat(count);
}
