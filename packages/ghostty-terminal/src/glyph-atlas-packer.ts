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
    let best: Shelf | null = null;
    // 页底已放不下新货架时，退回去用「留给高字形」的货架剩余宽度，而不是宣告整页已满。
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
    if (!best) {
      if (this.nextY + height > this.height) {
        best = fallback;
        if (!best) {
          return null;
        }
      } else {
        best = { y: this.nextY, height, x: 0 };
        this.shelves.push(best);
        this.nextY += height;
      }
    }
    const position = { x: best.x, y: best.y };
    best.x += width;
    return position;
  }

  reset(): void {
    this.shelves = [];
    this.nextY = 0;
  }
}
