import { describe, expect, test } from 'bun:test';
import { type GhosttyBindings, getGhosttyBindings } from './ghostty-wasm';
import {
  type GhosttyRenderStateResources,
  createRenderState,
  disposeRenderStateResources,
  iterateRows,
  updateRenderState,
} from './render-state';
import { INTERN_LIMIT } from './render-state-color';
import { packBoolBytes } from './render-state-raw-cell';
import { ensureRenderStateScratch } from './render-state-read';
import type { GhosttyRenderCellStyle, GhosttyRenderRow } from './types';

const GRAPHEMES_BUF = 4;

type CellGetMultiArgs = Parameters<GhosttyBindings['exports']['ghostty_cell_get_multi']>;
const DUMMY_STYLE: GhosttyRenderCellStyle = {
  bold: false,
  italic: false,
  faint: false,
  blink: false,
  inverse: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  underline: 0,
};

function proxyBindings(
  real: GhosttyBindings,
  overrides: Record<string, unknown>,
  exportOverrides: Record<string, unknown> = {}
): GhosttyBindings {
  const exports = { ...real.exports, ...exportOverrides };
  return new Proxy(real, {
    get(target, property) {
      if (property === 'exports') {
        return exports;
      }
      if (typeof property === 'string' && property in overrides) {
        return overrides[property];
      }
      const value = Reflect.get(target, property) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as GhosttyBindings;
}

function forceWasmDecode(state: GhosttyRenderStateResources): void {
  const scratch = ensureRenderStateScratch(state);
  scratch.rawCellDecode = false;
  scratch.styleFlagsPackedOffset = -1;
}

type FrameShape = {
  rows: GhosttyRenderRow[];
  dirty: boolean[];
  reusedRows: boolean[];
  reusedCells: boolean[][];
  instanceIds: number[][];
};

type PathState = {
  state: GhosttyRenderStateResources;
  terminal: number;
  previous: GhosttyRenderRow[];
  instances: Map<object, number>;
};

function instanceId(instances: Map<object, number>, value: object | null): number {
  if (value === null) {
    return -1;
  }
  const known = instances.get(value);
  if (known !== undefined) {
    return known;
  }
  instances.set(value, instances.size);
  return instances.size - 1;
}

// 内插实例的身份按首次出现顺序编号，两条路径编号序列一致即复用/新建行为一致
function readFrame(path: PathState): FrameShape {
  const rows = Array.from(iterateRows(path.state));
  const { previous, instances } = path;
  path.previous = rows;
  return {
    rows,
    dirty: rows.map((row) => row.dirty),
    reusedRows: rows.map((row, y) => row === previous[y]),
    reusedCells: rows.map((row, y) => row.cells.map((cell, x) => cell === previous[y]?.cells[x])),
    instanceIds: rows.map((row) =>
      row.cells.flatMap((cell) => [
        instanceId(instances, cell.style),
        instanceId(instances, cell.fgColor),
        instanceId(instances, cell.bgColor),
      ])
    ),
  };
}

// 渲染状态更新会消费终端的 dirty 位，两条路径各用一个喂相同输入的终端
async function compareWithWasmDecode(
  frames: readonly string[],
  cols: number,
  rows: number,
  beforeFrame: (state: GhosttyRenderStateResources, frameIndex: number) => void = () => {}
): Promise<GhosttyRenderRow[]> {
  const bindings = await getGhosttyBindings();
  const paths: PathState[] = [0, 1].map(() => ({
    state: createRenderState(bindings),
    terminal: bindings.createTerminal(cols, rows, 50),
    previous: [],
    instances: new Map(),
  }));
  const [fast, slow] = paths;
  try {
    expect(ensureRenderStateScratch(fast.state).rawCellDecode).toBe(true);
    forceWasmDecode(slow.state);
    for (const [frameIndex, frame] of frames.entries()) {
      const shapes = paths.map((path) => {
        beforeFrame(path.state, frameIndex);
        bindings.writeVt(path.terminal, frame);
        updateRenderState(path.state, path.terminal);
        return readFrame(path);
      });
      expect(shapes[0]).toEqual(shapes[1]);
    }
    return fast.previous;
  } finally {
    for (const path of paths) {
      disposeRenderStateResources(path.state);
      bindings.freeTerminal(path.terminal);
    }
  }
}

const FRAMES = [
  'plain ASCII ~!@#$%^&*()_+\r\n中文宽字符 混排 abc\r\n',
  'é ạ̈ 👍🏽 👨‍👩‍👧 🇨🇳 x‍y\r\n',
  '\x1b]8;;http://example.com/a\x1b\\link\x1b]8;;\x1b\\ tail\r\n',
  '\x1b[1mB\x1b[0m\x1b[3mI\x1b[0m\x1b[4mU\x1b[4:3mC\x1b[21mD\x1b[0m\x1b[7mR\x1b[0m\x1b[2mF\x1b[0m',
  '\x1b[5mK\x1b[0m\x1b[8mH\x1b[0m\x1b[9mS\x1b[0m\x1b[53mO\x1b[0m\x1b[1;3;4;7;9mALL\x1b[0m\r\n',
  '\x1b[38;5;196mP\x1b[48;5;21mQ\x1b[38;2;1;2;3mT\x1b[48;2;250;128;7mU\x1b[39mV\x1b[49mW\r\n',
  '\x1b[44m\x1b[K\x1b[0m\r\n\x1b[48;2;9;8;7m   \x1b[2K\x1b[0m\r\n',
  '\x1b[1"qprot\x1b[0"q \x1b[31;42m中\x1b[0m\r\n',
  `${'x'.repeat(23)}中文\r\n`,
  `e${'́'.repeat(70)} z\r\n`,
  '\x1b[H\x1b[32m12345 \x1b[33m12345 \x1b[0m中文 👍🏽 é',
  '\x1b[H\x1b[35;46m12345 \x1b[36;41m12345 \x1b[0m中文 👍🏽 é',
  '\x1b[2J\x1b[H',
];

describe('render-state raw cell JS 解码', () => {
  test('自检在随包 wasm 上通过并启用 JS 解码', async () => {
    const bindings = await getGhosttyBindings();
    const state = createRenderState(bindings);
    try {
      const scratch = ensureRenderStateScratch(state);
      expect(scratch.rawCellDecode).toBe(true);
      expect(scratch.styleFlagsPackedOffset).toBeGreaterThanOrEqual(0);
    } finally {
      disposeRenderStateResources(state);
    }
  });

  test('wasm 解码与 JS 解码不一致时该 bindings 永久回退', async () => {
    const real = await getGhosttyBindings();
    let calls = 0;
    const bindings = proxyBindings(
      real,
      {},
      {
        ghostty_cell_get_multi: (...args: CellGetMultiArgs) => {
          calls += 1;
          const result = real.exports.ghostty_cell_get_multi(...args);
          const wideOut = real.view().getUint32(args[3], true);
          real.view().setInt32(wideOut, 3 - real.view().getInt32(wideOut, true), true);
          return result;
        },
      }
    );
    const first = createRenderState(bindings);
    const second = createRenderState(bindings);
    try {
      expect(ensureRenderStateScratch(first).rawCellDecode).toBe(false);
      const afterFirst = calls;
      expect(ensureRenderStateScratch(second).rawCellDecode).toBe(false);
      expect(calls).toBe(afterFirst);
    } finally {
      disposeRenderStateResources(first);
      disposeRenderStateResources(second);
    }
  });

  test('单码点 cell 不再调用 GRAPHEMES_BUF 与 raw-cell get_multi', async () => {
    const real = await getGhosttyBindings();
    const terminal = real.createTerminal(8, 2, 20);
    let graphemeBufCalls = 0;
    let rawMultiCalls = 0;
    const bindings = proxyBindings(
      real,
      {
        getRenderStateRowCellValueResult: (cells: number, data: number, out: number) => {
          if (data === GRAPHEMES_BUF) {
            graphemeBufCalls += 1;
          }
          return real.getRenderStateRowCellValueResult(cells, data, out);
        },
      },
      {
        ghostty_cell_get_multi: (...args: CellGetMultiArgs) => {
          rawMultiCalls += 1;
          return real.exports.ghostty_cell_get_multi(...args);
        },
      }
    );
    const state = createRenderState(bindings);
    try {
      ensureRenderStateScratch(state);
      const selfCheckCalls = rawMultiCalls;
      bindings.writeVt(terminal, 'ab中\x1b[31mx\r\né');
      updateRenderState(state, terminal);
      Array.from(iterateRows(state));
      expect(rawMultiCalls).toBe(selfCheckCalls);
      expect(graphemeBufCalls).toBe(1);
    } finally {
      disposeRenderStateResources(state);
      real.freeTerminal(terminal);
    }
  });

  test('逐帧输出、复用、dirty 与内插实例身份和 wasm 解码路径完全一致', async () => {
    const rows = await compareWithWasmDecode(FRAMES, 24, 12);
    expect(rows.flatMap((row) => row.cells).length).toBeGreaterThan(0);
  });

  test('颜色/样式内插表在行内被清空时与逐格查表结果一致', async () => {
    const segments = Array.from(
      { length: 12 },
      (_, index) => `\x1b[38;2;${index};1;1;48;2;${index};2;2;${index % 2 ? 1 : 3}mab`
    ).join('');
    // 预热一帧让调色板入表，再把两张表填到只差一项：首格 fg miss 填满，bg miss 触发整表清空，
    // 同色的下一格必须拿到清空后重新内插的新实例
    const fillBeforeRows = (state: GhosttyRenderStateResources, frameIndex: number) => {
      if (frameIndex !== 1) {
        return;
      }
      for (let key = 0; state.colorCache.size < INTERN_LIMIT - 1; key += 1) {
        state.colorCache.set(0x80_0000 + key, { r: 128, g: 0, b: key & 0xff });
      }
      for (let key = 0; state.styleCache.size < INTERN_LIMIT - 1; key += 1) {
        state.styleCache.set(0x10_0000 + key, DUMMY_STYLE);
      }
    };
    const [row] = await compareWithWasmDecode(['x', `\x1b[H${segments}`], 24, 2, fillBeforeRows);
    const [first, second] = row.cells;
    expect(second.fgColor).toEqual(first.fgColor);
    expect(second.fgColor).not.toBe(first.fgColor);
    expect(second.bgColor).toBe(first.bgColor);
  });

  test('覆盖的内容确实走到各类 cell', async () => {
    const bindings = await getGhosttyBindings();
    const terminal = bindings.createTerminal(24, 12, 50);
    const state = createRenderState(bindings);
    try {
      for (const frame of FRAMES.slice(0, -1)) {
        bindings.writeVt(terminal, frame);
      }
      updateRenderState(state, terminal);
      const cells = Array.from(iterateRows(state)).flatMap((row) => row.cells);
      const kinds = new Set(cells.map((cell) => cell.widthKind));
      expect([...kinds].sort()).toEqual(['narrow', 'spacer-head', 'spacer-tail', 'wide']);
      expect(cells.some((cell) => cell.hasHyperlink)).toBe(true);
      expect(cells.some((cell) => cell.codepoints.length > 64)).toBe(true);
      expect(cells.some((cell) => cell.codepoints.length === 2)).toBe(true);
      expect(cells.some((cell) => !cell.hasText && cell.bgColor !== null)).toBe(true);
      expect(cells.some((cell) => cell.style.underline === 3)).toBe(true);
      expect(cells.some((cell) => cell.style.inverse && cell.style.bold)).toBe(true);
    } finally {
      disposeRenderStateResources(state);
      bindings.freeTerminal(terminal);
    }
  });

  test('非 0/1 的 bool 字节交回逐字节路径', () => {
    expect(packBoolBytes(0x0100_0001, 0x0001_0100)).toBe(0b0110_1001);
    expect(packBoolBytes(0, 0)).toBe(0);
    expect(packBoolBytes(0x0101_0101, 0x0101_0101)).toBe(0xff);
    expect(packBoolBytes(0x0000_0002, 0)).toBe(-1);
    expect(packBoolBytes(0, 0xff00_0000)).toBe(-1);
  });
});
