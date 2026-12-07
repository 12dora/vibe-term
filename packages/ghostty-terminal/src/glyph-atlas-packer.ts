type Shelf = { y: number; height: number; x: number };

// 货架式装箱：同一货架上的字形高度相近（不超过货架高），宽度从左往右排。
// 终端字形高度集中在少数几档（单字 / 带升降部 / 宽字符），货架浪费很小。
export class ShelfPacker {
  private shelves: Shelf[] = [];
  private nextY = 0;

  constructor(
    readonly width: number,
    readonly height: number
  ) {}

  /** 已占用的行数（自顶向下）：之下的页内容全空，重建纹理时不必上传。 */
  get usedHeight(): number {
    return this.nextY;
  }

  place(width: number, height: number): { x: number; y: number } | null {
    if (width > this.width || height > this.height) {
      return null;
    }
    const shelf = this.pickShelf(width, height) ?? this.openShelf(height);
    if (!shelf) {
      return null;
    }
    const position = { x: shelf.x, y: shelf.y };
    shelf.x += width;
    return position;
  }

  // 现有货架里挑最合适的；页底已放不下新货架时（best 为空）退回「留给高字形」的货架剩余宽度，
  // 而不是宣告整页已满。
  private pickShelf(width: number, height: number): Shelf | null {
    let best: Shelf | null = null;
    let fallback: Shelf | null = null;
    for (const shelf of this.shelves) {
      if (shelf.height < height || shelf.x + width > this.width) {
        continue;
      }
      if (!fallback || shelf.height < fallback.height) {
        fallback = shelf;
      }
      // 太高的货架留给高字形，避免矮字形把它们占满。
      if (shelf.height > height * 2 && shelf.height - height > 8) {
        continue;
      }
      if (!best || shelf.height < best.height) {
        best = shelf;
      }
    }
    if (best) {
      return best;
    }
    return this.nextY + height > this.height ? fallback : null;
  }

  private openShelf(height: number): Shelf | null {
    if (this.nextY + height > this.height) {
      return null;
    }
    const shelf = { y: this.nextY, height, x: 0 };
    this.shelves.push(shelf);
    this.nextY += height;
    return shelf;
  }

  reset(): void {
    this.shelves = [];
    this.nextY = 0;
  }
}
