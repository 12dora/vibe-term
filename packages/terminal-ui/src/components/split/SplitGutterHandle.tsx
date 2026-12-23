// 分隔条的命中区与可见线：拖拽由宿主处理，聚焦后可用方向键逐格调整。

import type { KeyboardEvent, PointerEvent } from 'react';
import type { SplitGutter } from '../splitLayoutGeometry';
import { type GutterKeyResize, gutterKeyResize } from './gutterKeyResize';

export interface SplitGutterHandleProps {
  gutter: SplitGutter;
  isDragging: boolean;
  /** 被调整的 pane 名称 */
  label: string;
  size: number;
  maxSize: number;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onResize: (size: GutterKeyResize) => void;
}

export function SplitGutterHandle(props: SplitGutterHandleProps) {
  const { gutter, isDragging, size, onResize } = props;
  const isVertical = gutter.axis === 'x';

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = gutterKeyResize(gutter.axis, size, event.key);
    if (!next) return;
    event.preventDefault();
    onResize(next);
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: 可拖拽、可聚焦的分隔条不能用 <hr>
    <div
      role="separator"
      aria-orientation={isVertical ? 'vertical' : 'horizontal'}
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={props.maxSize}
      aria-valuenow={size}
      tabIndex={0}
      data-testid="split-gutter"
      data-axis={gutter.axis}
      className={`absolute touch-none select-none ${
        isVertical
          ? '-inset-x-1 inset-y-0 cursor-col-resize'
          : 'inset-x-0 -inset-y-1 cursor-row-resize'
      }`}
      onPointerDown={props.onPointerDown}
      onKeyDown={onKeyDown}
    >
      <div
        className={`absolute bg-foreground/[0.08] transition-colors duration-(--vibeterm-motion-fast) ease-out motion-reduce:transition-none ${
          isVertical
            ? 'inset-y-0 left-1/2 w-px -translate-x-1/2'
            : 'inset-x-0 top-1/2 h-px -translate-y-1/2'
        } ${isDragging ? 'bg-primary/60' : 'hover:bg-primary/50'}`}
      />
    </div>
  );
}
