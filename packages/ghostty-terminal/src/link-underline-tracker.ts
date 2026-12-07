import type { LinkUnderlineSegment } from './terminal-links';
import type { GhosttyRenderCell, GhosttyRenderRow } from './types';

// 已画的一段下划线 + 画下时那一行的签名：段内各格与左右各一格边界（行边缘记 null；
// 左边界是宽字符的 spacer-tail 时连主格一起记）。签名只看文字 / 宽度类别 / OSC 8 标记，
// 不看颜色：主题切换让所有行变脏，但链接没变。OSC 8 段另记画下时的 URI（'' = 未知）。
export type TrackedLinkSegment = LinkUnderlineSegment & {
  signatureStart: number;
  cells: (GhosttyRenderCell | null)[];
  explicit: boolean;
  uri: string;
  wrap: boolean;
  wrapContinuation: boolean;
  touchesStart: boolean;
  touchesEnd: boolean;
};

/** 读视口第 row 行上与 segment 同列的 OSC 8 段 URI；读不到（含内核不同步）返回 null。 */
export type ExplicitUriReader = (row: number, segment: LinkUnderlineSegment) => string | null;

const KEEP = 0;
const DROP = 1;
const RELOCATE = 2;
type Verdict = typeof KEEP | typeof DROP | typeof RELOCATE;

// render-state 每列一格且 cells[i].x === i；不成立时按 x 查找兜底。
function cellAt(row: GhosttyRenderRow, col: number): GhosttyRenderCell | null {
  const cells = row.cells;
  const cell = cells[col];
  if (cell && cell.x === col) {
    return cell;
  }
  if (col < 0 || (col >= cells.length && cells[cells.length - 1]?.x === cells.length - 1)) {
    return null;
  }
  return cells.find((candidate) => candidate.x === col) ?? null;
}

export function rowAt(rows: readonly GhosttyRenderRow[], y: number): GhosttyRenderRow | undefined {
  const row = rows[y];
  if (row && row.y === y) {
    return row;
  }
  if (y < 0 || (y >= rows.length && rows[rows.length - 1]?.y === rows.length - 1)) {
    return undefined;
  }
  return rows.find((candidate) => candidate.y === y);
}

// 窄格的未写空格 '' 与显式空格 ' ' 对链接检测等价（selection-model 同样按空格处理）。
function cellText(cell: GhosttyRenderCell): string {
  return cell.widthKind === 'narrow' && cell.text === '' ? ' ' : cell.text;
}

function sameCell(a: GhosttyRenderCell | null, b: GhosttyRenderCell | null): boolean {
  if (a === b) {
    return true;
  }
  return (
    a !== null &&
    b !== null &&
    cellText(a) === cellText(b) &&
    a.widthKind === b.widthKind &&
    a.hasHyperlink === b.hasHyperlink
  );
}

function signatureCells(
  segment: LinkUnderlineSegment,
  row: GhosttyRenderRow,
  signatureStart: number
): { cells: (GhosttyRenderCell | null)[]; explicit: boolean } {
  const cells: (GhosttyRenderCell | null)[] = [];
  let explicit = false;
  for (let col = signatureStart; col <= segment.endCol + 1; col += 1) {
    const cell = cellAt(row, col);
    cells.push(cell);
    if (cell?.hasHyperlink && col >= segment.startCol && col <= segment.endCol) {
      explicit = true;
    }
  }
  return { cells, explicit };
}

const NO_ROW: GhosttyRenderRow = {
  y: -1,
  dirty: true,
  wrap: false,
  wrapContinuation: false,
  text: '',
  cells: [],
};

export function captureSegment(
  segment: LinkUnderlineSegment,
  source: GhosttyRenderRow | undefined
): TrackedLinkSegment {
  const row = source ?? NO_ROW;
  const leftTail = cellAt(row, segment.startCol - 1)?.widthKind === 'spacer-tail';
  const signatureStart = segment.startCol - (leftTail ? 2 : 1);
  const { cells, explicit } = signatureCells(segment, row, signatureStart);
  return {
    row: segment.row,
    startCol: segment.startCol,
    endCol: segment.endCol,
    signatureStart,
    cells,
    explicit,
    uri: '',
    wrap: row.wrap,
    wrapContinuation: row.wrapContinuation,
    touchesStart: segment.startCol <= 0,
    touchesEnd: touchesRowEnd(segment.endCol, row),
  };
}

// 末列是 spacer-head（宽字符放不下折到下一行）时，止于其前一列的段同样贴着接缝。
function touchesRowEnd(endCol: number, row: GhosttyRenderRow): boolean {
  const lastCol = row.cells.length - 1;
  if (endCol >= lastCol) {
    return true;
  }
  return endCol === lastCol - 1 && cellAt(row, lastCol)?.widthKind === 'spacer-head';
}

// 同一列区间（含边界格）在 row 上是否与画下时一致。
export function segmentMatchesRow(segment: TrackedLinkSegment, row: GhosttyRenderRow): boolean {
  if (row.wrap !== segment.wrap || row.wrapContinuation !== segment.wrapContinuation) {
    return false;
  }
  const first = segment.signatureStart;
  for (let index = 0; index < segment.cells.length; index += 1) {
    if (!sameCell(segment.cells[index] ?? null, cellAt(row, first + index))) {
      return false;
    }
  }
  return true;
}

// 段贴着软换行接缝：正则按逻辑行检测，接缝另一侧的行一变，本段就可能不再成立。
function crossesWrap(segment: TrackedLinkSegment): boolean {
  return (segment.touchesEnd && segment.wrap) || (segment.touchesStart && segment.wrapContinuation);
}

// 沿软换行链在视口内走：step=1 向后（经过的行 wrap 为真才继续），step=-1 向前（wrapContinuation）。
function wrapChainDirty(rows: readonly GhosttyRenderRow[], from: number, step: 1 | -1): boolean {
  let row = rowAt(rows, from + step);
  while (row) {
    if (row.dirty) {
      return true;
    }
    if (step === 1 ? !row.wrap : !row.wrapContinuation) {
      return false;
    }
    row = rowAt(rows, row.y + step);
  }
  return false;
}

// 同一软换行逻辑行里本行以外任一可见行变脏，贴着接缝的段就可能不再成立。
function wrapNeighbourDirty(
  segment: TrackedLinkSegment,
  rows: readonly GhosttyRenderRow[]
): boolean {
  if (segment.touchesEnd && segment.wrap && wrapChainDirty(rows, segment.row, 1)) {
    return true;
  }
  return segment.touchesStart && segment.wrapContinuation && wrapChainDirty(rows, segment.row, -1);
}

// OSC 8 段的 URI 不在签名里：只有画下时的 URI 已知、且能读目标行 URI 时才允许搬移。
function relocatable(segment: TrackedLinkSegment, readUri: ExplicitUriReader | undefined): boolean {
  if (crossesWrap(segment)) {
    return false;
  }
  return !segment.explicit || (readUri !== undefined && segment.uri !== '');
}

function checkSegment(
  segment: TrackedLinkSegment,
  rows: readonly GhosttyRenderRow[],
  scrolled: boolean,
  readUri: ExplicitUriReader | undefined
): Verdict {
  const row = rowAt(rows, segment.row);
  if (!row) {
    return DROP;
  }
  if ((scrolled || row.dirty) && !segmentMatchesRow(segment, row)) {
    return relocatable(segment, readUri) ? RELOCATE : DROP;
  }
  return wrapNeighbourDirty(segment, rows) ? DROP : KEEP;
}

// 候选行的 URI 只在签名已吻合后才读（罕见路径）；读不到或不同即不算候选。
function sameUri(
  segment: TrackedLinkSegment,
  row: GhosttyRenderRow,
  readUri: ExplicitUriReader | undefined
): boolean {
  return !segment.explicit || readUri?.(row.y, segment) === segment.uri;
}

// 在本帧的脏行里找同列签名（OSC 8 段还要同 URI）完全一致、离原行最近的一行；
// 等距的多个候选无法判定，放弃。
function nearestMatchingRow(
  segment: TrackedLinkSegment,
  dirtyRows: readonly GhosttyRenderRow[],
  readUri: ExplicitUriReader | undefined
): number | null {
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  let tie = false;
  for (const row of dirtyRows) {
    const distance = Math.abs(row.y - segment.row);
    if (distance === 0 || distance > bestDistance || !segmentMatchesRow(segment, row)) {
      continue;
    }
    if (!sameUri(segment, row, readUri)) {
      continue;
    }
    tie = distance === bestDistance;
    best = row.y;
    bestDistance = distance;
  }
  return tie ? null : best;
}

function overlapsAny(
  segments: readonly LinkUnderlineSegment[],
  row: number,
  startCol: number,
  endCol: number
): boolean {
  return segments.some(
    (other) => other.row === row && other.startCol <= endCol && startCol <= other.endCol
  );
}

export function sameGeometry(
  current: readonly LinkUnderlineSegment[],
  next: readonly LinkUnderlineSegment[]
): boolean {
  if (current.length !== next.length) {
    return false;
  }
  return next.every((segment) =>
    current.some(
      (other) =>
        other.row === segment.row &&
        other.startCol === segment.startCol &&
        other.endCol === segment.endCol
    )
  );
}

// 已画下划线段的逐段有效性：滚动按绝对行平移，脏行按签名逐段复核，只丢真正变了的段；
// 整屏上移（alt screen 重排）时被丢的段可落到最近的同签名脏行。每帧只碰已画段与脏行。
export class LinkUnderlineTracker {
  private kept: TrackedLinkSegment[] = [];
  private spare: TrackedLinkSegment[] = [];
  private readonly dropped: TrackedLinkSegment[] = [];
  private readonly dirtyRows: GhosttyRenderRow[] = [];

  get size(): number {
    return this.kept.length;
  }

  segments(): LinkUnderlineSegment[] {
    return this.kept.map(({ row, startCol, endCol }) => ({ row, startCol, endCol }));
  }

  clear(): boolean {
    const had = this.kept.length > 0;
    this.kept.length = 0;
    return had;
  }

  // 重算结果整体替换已画集合（签名取自当前行，OSC 8 段经 readUri 记下 URI）；返回几何是否变化。
  replace(
    segments: readonly LinkUnderlineSegment[],
    rows: readonly GhosttyRenderRow[],
    readUri?: ExplicitUriReader
  ): boolean {
    const changed = !sameGeometry(this.kept, segments);
    const next = this.spare;
    next.length = 0;
    for (const segment of segments) {
      const tracked = captureSegment(segment, rowAt(rows, segment.row));
      if (tracked.explicit && readUri) {
        tracked.uri = readUri(segment.row, segment) ?? '';
      }
      next.push(tracked);
    }
    this.spare = this.kept;
    this.kept = next;
    return changed;
  }

  // shift = 旧 offset − 新 offset（同一绝对行在视口内的行号变化）；返回已画集合是否变化。
  // readUri 只在搬移 OSC 8 段时调用。
  advance(
    shift: number,
    rows: readonly GhosttyRenderRow[],
    scrolled: boolean,
    readUri?: ExplicitUriReader
  ): boolean {
    if (this.kept.length === 0) {
      return false;
    }
    const next = this.spare;
    next.length = 0;
    this.dropped.length = 0;
    let changed = shift !== 0;
    for (const segment of this.kept) {
      segment.row += shift;
      const verdict = checkSegment(segment, rows, scrolled, readUri);
      if (verdict === KEEP) {
        next.push(segment);
        continue;
      }
      changed = true;
      if (verdict === RELOCATE) {
        this.dropped.push(segment);
      }
    }
    if (this.dropped.length > 0) {
      this.relocate(rows, next, readUri);
    }
    this.spare = this.kept;
    this.kept = next;
    return changed;
  }

  private relocate(
    rows: readonly GhosttyRenderRow[],
    next: TrackedLinkSegment[],
    readUri: ExplicitUriReader | undefined
  ): void {
    const dirtyRows = this.dirtyRows;
    dirtyRows.length = 0;
    for (const row of rows) {
      if (row.dirty) {
        dirtyRows.push(row);
      }
    }
    for (const segment of this.dropped) {
      const target = nearestMatchingRow(segment, dirtyRows, readUri);
      if (target === null || overlapsAny(next, target, segment.startCol, segment.endCol)) {
        continue;
      }
      segment.row = target;
      next.push(segment);
    }
    this.dropped.length = 0;
    dirtyRows.length = 0;
  }
}
