import { describe, expect, test } from 'bun:test';
import { LinkUnderlineTracker } from './link-underline-tracker';
import type { GhosttyRenderCell, GhosttyRenderRow } from './types';

const STYLE = {} as GhosttyRenderCell['style'];

function cell(x: number, text: string, widthKind: GhosttyRenderCell['widthKind']) {
  return {
    x,
    text,
    codepoints: [],
    widthKind,
    hasText: text !== '',
    hasHyperlink: false,
    style: STYLE,
    fgColor: null,
    bgColor: null,
  } satisfies GhosttyRenderCell;
}

type LineOptions = {
  dirty?: boolean;
  wrap?: boolean;
  wrapContinuation?: boolean;
  width?: number;
  /** 带 OSC 8 标记的列区间（含两端） */
  link?: [number, number];
  /** 末列换成 spacer-head（宽字符放不下折到下一行） */
  spacerHead?: boolean;
};

// 每列一格；CJK / 全角字符占两列（wide + spacer-tail），不足 width 的列补空格。
function line(y: number, text: string, options: LineOptions = {}): GhosttyRenderRow {
  const cells: GhosttyRenderCell[] = [];
  for (const char of text) {
    if (/[⺀-鿿！-｠]/.test(char)) {
      cells.push(cell(cells.length, char, 'wide'));
      cells.push(cell(cells.length, '', 'spacer-tail'));
    } else {
      cells.push(cell(cells.length, char, 'narrow'));
    }
  }
  while (cells.length < (options.width ?? 40)) {
    cells.push(cell(cells.length, ' ', 'narrow'));
  }
  if (options.spacerHead) {
    cells[cells.length - 1] = cell(cells.length - 1, '', 'spacer-head');
  }
  const [linkStart, linkEnd] = options.link ?? [0, -1];
  for (let col = linkStart; col <= linkEnd; col += 1) {
    const linked = cells[col];
    if (linked) cells[col] = { ...linked, hasHyperlink: true };
  }
  return {
    y,
    dirty: options.dirty ?? false,
    wrap: options.wrap ?? false,
    wrapContinuation: options.wrapContinuation ?? false,
    text,
    cells,
  };
}

function screen(lines: string[], dirty: number[] = []): GhosttyRenderRow[] {
  return lines.map((text, y) => line(y, text, { dirty: dirty.includes(y) }));
}

const URL_LINE = '● see https://example.com/a now';
const URL_SEGMENT = { row: 1, startCol: 6, endCol: 26 };

function tracked(lines: string[], segments = [URL_SEGMENT]) {
  const tracker = new LinkUnderlineTracker();
  expect(tracker.replace(segments, screen(lines))).toBeTrue();
  return tracker;
}

describe('LinkUnderlineTracker', () => {
  test('滚动按绝对行平移：上下都保留同一绝对行，移出视口的段丢弃', () => {
    const lines = ['top', URL_LINE, 'tail'];
    const tracker = tracked(lines);

    const down = ['', 'top', URL_LINE];
    expect(tracker.advance(1, screen(down), true)).toBeTrue();
    expect(tracker.segments()).toEqual([{ ...URL_SEGMENT, row: 2 }]);

    expect(tracker.advance(-2, screen([URL_LINE, 'tail', '']), true)).toBeTrue();
    expect(tracker.segments()).toEqual([{ ...URL_SEGMENT, row: 0 }]);

    expect(tracker.advance(-1, screen(['tail', '', '']), true)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('滚动后同一行内容对不上签名：丢弃', () => {
    const tracker = tracked(['top', URL_LINE, 'tail']);
    expect(tracker.advance(1, screen(['', 'top', 'something else']), true)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('脏行里段外的格子变化（行首 ●、行尾计时器）保留段，集合不变', () => {
    const tracker = tracked(['top', URL_LINE]);
    const blink = screen(['top', '  see https://example.com/a now'], [1]);
    expect(tracker.advance(0, blink, false)).toBeFalse();
    const timer = screen(['top', '● see https://example.com/a now (3s)'], [1]);
    expect(tracker.advance(0, timer, false)).toBeFalse();
    expect(tracker.segments()).toEqual([URL_SEGMENT]);
  });

  test('段内格子变化：丢弃该段，其它段保留', () => {
    const other = { row: 0, startCol: 0, endCol: 18 };
    const tracker = tracked(['https://example.com', URL_LINE], [other, URL_SEGMENT]);
    const next = screen(['https://example.com', '● see https://example.com/b now'], [0, 1]);
    expect(tracker.advance(0, next, false)).toBeTrue();
    expect(tracker.segments()).toEqual([other]);
  });

  test('边界格变化（URL 多出一个字符）：丢弃', () => {
    const tracker = tracked(['top', URL_LINE]);
    const next = screen(['top', '● see https://example.com/ab now'], [1]);
    expect(tracker.advance(0, next, false)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('链接前有宽字符：按 x 映射列，段外改写不影响', () => {
    const wide = '界面 https://example.com/c';
    const segment = { row: 0, startCol: 5, endCol: 25 };
    const tracker = tracked([wide], [segment]);
    expect(tracker.advance(0, screen(['世界 https://example.com/c'], [0]), false)).toBeFalse();
    expect(tracker.segments()).toEqual([segment]);
    expect(tracker.advance(0, screen(['界面 https://example.com/d'], [0]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('软换行链接：接缝另一侧的行变脏即丢弃，接缝外的段不受影响', () => {
    const rows = (dirty: number[]) => [
      line(0, 'go https://exa', { width: 14, wrap: true, dirty: dirty.includes(0) }),
      line(1, 'mple.com/x', { width: 14, wrapContinuation: true, dirty: dirty.includes(1) }),
      line(2, 'plain', { width: 14, dirty: dirty.includes(2) }),
    ];
    const head = { row: 0, startCol: 3, endCol: 13 };
    const tail = { row: 1, startCol: 0, endCol: 9 };
    const tracker = new LinkUnderlineTracker();
    tracker.replace([head, tail], rows([]));

    expect(tracker.advance(0, rows([2]), false)).toBeFalse();
    expect(tracker.advance(0, rows([1]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([tail]);

    tracker.replace([head, tail], rows([]));
    expect(tracker.advance(0, rows([0]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([head]);
  });

  test('整屏上移：段落到最近的同签名脏行', () => {
    const tracker = tracked(['a', URL_LINE, 'b', 'c']);
    const next = screen([URL_LINE, 'b', 'c', 'd'], [0, 1, 2, 3]);
    expect(tracker.advance(0, next, false)).toBeTrue();
    expect(tracker.segments()).toEqual([{ ...URL_SEGMENT, row: 0 }]);
  });

  test('等距的两个候选行：无法判定，丢弃', () => {
    const tracker = tracked(['a', URL_LINE, 'b']);
    const next = screen([URL_LINE, 'x', URL_LINE], [0, 1, 2]);
    expect(tracker.advance(0, next, false)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('目标位置已被保留的段占用：丢弃', () => {
    const keep = { row: 0, startCol: 6, endCol: 26 };
    const tracker = tracked([URL_LINE, URL_LINE], [keep, URL_SEGMENT]);
    const next = screen([URL_LINE, 'x'], [0, 1]);
    expect(tracker.advance(0, next, false)).toBeTrue();
    expect(tracker.segments()).toEqual([keep]);
  });

  test('没有变化时不报告变化；重算结果几何相同也不报告', () => {
    const lines = ['top', URL_LINE];
    const tracker = tracked(lines);
    expect(tracker.advance(0, screen(lines), false)).toBeFalse();
    expect(tracker.advance(0, screen(lines, [0]), false)).toBeFalse();
    expect(tracker.replace([{ ...URL_SEGMENT }], screen(lines))).toBeFalse();
    expect(tracker.replace([], screen(lines))).toBeTrue();
  });
});

describe('LinkUnderlineTracker 审查补充', () => {
  test('末列是 spacer-head 时止于前一列的段也贴着接缝：下一行变脏即丢弃', () => {
    const rows = (dirty: number[]) => [
      line(0, 'go https://a/', {
        width: 14,
        wrap: true,
        spacerHead: true,
        dirty: dirty.includes(0),
      }),
      line(1, '中文.txt', { width: 14, wrapContinuation: true, dirty: dirty.includes(1) }),
    ];
    const head = { row: 0, startCol: 3, endCol: 12 };
    const tracker = new LinkUnderlineTracker();
    tracker.replace([head], rows([]));
    expect(tracker.advance(0, rows([1]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('跨三行的软换行链接：链上任一可见行变脏，接缝两端的段都丢弃', () => {
    const rows = (dirty: number[]) => [
      line(0, 'go https://exa', { width: 14, wrap: true, dirty: dirty.includes(0) }),
      line(1, 'mple.com/a/b/c', {
        width: 14,
        wrap: true,
        wrapContinuation: true,
        dirty: dirty.includes(1),
      }),
      line(2, 'd/e', { width: 14, wrapContinuation: true, dirty: dirty.includes(2) }),
    ];
    const first = { row: 0, startCol: 3, endCol: 13 };
    const last = { row: 2, startCol: 0, endCol: 2 };
    const tracker = new LinkUnderlineTracker();
    tracker.replace([first, last], rows([]));
    expect(tracker.advance(0, rows([2]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([last]);

    tracker.replace([first, last], rows([]));
    expect(tracker.advance(0, rows([0]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([first]);
  });

  test('左边界是宽字符的 spacer-tail：签名包含宽字符主格，改写它即丢弃', () => {
    const segment = { row: 0, startCol: 2, endCol: 9 };
    const tracker = tracked(['（src/a.ts'], [segment]);
    expect(tracker.advance(0, screen(['（src/a.ts more'], [0]), false)).toBeFalse();
    expect(tracker.advance(0, screen(['中src/a.ts'], [0]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('含 OSC 8 格子的段未记下 URI（不给 readUri）时不搬移，只丢弃', () => {
    const rows = (lines: string[], dirty: number[]) =>
      lines.map((text, y) =>
        line(y, text, {
          dirty: dirty.includes(y),
          link: text === 'LABEL Docs' ? [6, 9] : undefined,
        })
      );
    const segment = { row: 1, startCol: 6, endCol: 9 };
    const tracker = new LinkUnderlineTracker();
    tracker.replace([segment], rows(['a', 'LABEL Docs', 'b'], []));
    expect(tracker.advance(0, rows(['LABEL Docs', 'b', 'c'], [0, 1, 2]), false)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('边界窄格的未写空格与显式空格视为相同', () => {
    const tracker = tracked(['top', URL_LINE]);
    const next = screen(['top', URL_LINE], [1]);
    const boundary = next[1]?.cells[27];
    if (!boundary) throw new Error('boundary cell missing');
    next[1]?.cells.splice(27, 1, { ...boundary, text: '', hasText: false });
    expect(tracker.advance(0, next, false)).toBeFalse();
    expect(tracker.segments()).toEqual([URL_SEGMENT]);
  });
});

describe('LinkUnderlineTracker OSC 8 段按 URI 搬移', () => {
  const labelRows = (lines: string[], dirty: number[]) =>
    lines.map((text, y) =>
      line(y, text, {
        dirty: dirty.includes(y),
        link: text === 'LABEL Docs' ? [6, 9] : undefined,
      })
    );
  const segment = { row: 1, startCol: 6, endCol: 9 };
  const DOCS = 'https://example.com/docs';

  // uris[y] 是第 y 行该列区间的 URI；null 表示读不到（如内核不同步）。
  function reader(uris: (string | null)[]) {
    const calls: number[] = [];
    const read = (row: number) => {
      calls.push(row);
      return uris[row] ?? null;
    };
    return { read, calls };
  }

  function drawn() {
    const tracker = new LinkUnderlineTracker();
    const source = labelRows(['a', 'LABEL Docs', 'b'], []);
    tracker.replace([segment], source, reader([null, DOCS]).read);
    return tracker;
  }

  test('整屏上移且目标行 URI 相同：当帧搬到新行', () => {
    const tracker = drawn();
    const target = reader([DOCS, null, null]);
    const shifted = labelRows(['LABEL Docs', 'b', 'c'], [0, 1, 2]);
    expect(tracker.advance(0, shifted, false, target.read)).toBeTrue();
    expect(tracker.segments()).toEqual([{ ...segment, row: 0 }]);
    expect(target.calls).toEqual([0]);
  });

  test('目标行文字相同但 URI 不同（javascript:）：丢弃', () => {
    const tracker = drawn();
    const target = reader(['javascript:alert(1)', null, null]);
    const shifted = labelRows(['LABEL Docs', 'b', 'c'], [0, 1, 2]);
    expect(tracker.advance(0, shifted, false, target.read)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
  });

  test('读不到目标行 URI（内核不同步）：丢弃', () => {
    const tracker = drawn();
    const target = reader([null, null, null]);
    const shifted = labelRows(['LABEL Docs', 'b', 'c'], [0, 1, 2]);
    expect(tracker.advance(0, shifted, false, target.read)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
    expect(target.calls).toEqual([0]);
  });

  test('画下时 URI 未知：不搬移，也不去读目标行', () => {
    const tracker = new LinkUnderlineTracker();
    tracker.replace([segment], labelRows(['a', 'LABEL Docs', 'b'], []), reader([]).read);
    const target = reader([DOCS, null, null]);
    const shifted = labelRows(['LABEL Docs', 'b', 'c'], [0, 1, 2]);
    expect(tracker.advance(0, shifted, false, target.read)).toBeTrue();
    expect(tracker.segments()).toEqual([]);
    expect(target.calls).toEqual([]);
  });

  test('签名不吻合的行不读 URI；段未变的帧不读 URI', () => {
    const tracker = drawn();
    const target = reader([DOCS, DOCS, DOCS]);
    const unchanged = labelRows(['x', 'LABEL Docs', 'y'], [0, 1, 2]);
    expect(tracker.advance(0, unchanged, false, target.read)).toBeFalse();
    expect(target.calls).toEqual([]);
  });
});
