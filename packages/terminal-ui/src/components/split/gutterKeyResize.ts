// 分隔条的方向键调整：每次一格，结果是 resize-pane 的绝对尺寸。

import type { SplitGutter } from '../splitLayoutGeometry';

export interface GutterKeyResize {
  cols?: number;
  rows?: number;
}

const MIN_PANE_CELLS = 2;

const KEY_STEPS: Record<SplitGutter['axis'], Record<string, number>> = {
  x: { ArrowLeft: -1, ArrowRight: 1 },
  y: { ArrowUp: -1, ArrowDown: 1 },
};

export function gutterKeyResize(
  axis: SplitGutter['axis'],
  currentCells: number,
  key: string
): GutterKeyResize | null {
  const step = KEY_STEPS[axis][key];
  if (step === undefined) return null;
  const target = currentCells + step;
  if (target < MIN_PANE_CELLS) return null;
  return axis === 'x' ? { cols: target } : { rows: target };
}
