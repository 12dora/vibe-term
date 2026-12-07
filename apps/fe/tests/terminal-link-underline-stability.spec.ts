import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import { createLocalDevice, waitForCanvasTerminal } from './helpers/device';
import { createSinglePaneSession, ensureCleanSession, tmux } from './helpers/tmux';

// 链接下划线不随 TUI 重绘闪烁：Claude Code 在 tmux 里不发 DEC 2026，约每 100ms 重画一次，
// 链接行行首的 ● 在闪。段外的格子变化不能清掉下划线，采样期间下划线应一直在。

const URL = 'https://example.com/stable-link';
const SAMPLE_MS = 2000;
const SAMPLE_INTERVAL_MS = 30;

type TextRange = { row: number; startCol: number; endCol: number };

async function findText(page: Page, needle: string): Promise<TextRange | null> {
  return page.evaluate((target) => {
    const term = (window as any).__vibetermE2eXterm;
    if (!term) return null;
    const buffer = term.buffer.active;
    const start = buffer.viewportY;
    const end = Math.min(buffer.length, start + term.rows);
    for (let y = start; y < end; y += 1) {
      const text = buffer.getLine(y)?.translateToString(false) ?? '';
      const col = text.indexOf(target);
      if (col >= 0) return { row: y - start, startCol: col, endCol: col + target.length - 1 };
    }
    return null;
  }, needle);
}

async function waitText(page: Page, needle: string): Promise<TextRange> {
  let range: TextRange | null = null;
  await expect
    .poll(
      async () => {
        range = await findText(page, needle);
        return range;
      },
      { timeout: 15_000 }
    )
    .not.toBeNull();
  if (!range) throw new Error(`text not found: ${needle}`);
  return range;
}

type SampleResult = {
  appeared: boolean;
  flipping: boolean;
  present: number;
  total: number;
  flips: number;
};

// 在页面内等下划线首次出现、再等到第 0 列第一次翻转（确认改写循环已在跑），然后按固定间隔
// 采样 link 层该区间的像素与第 0 列字符：返回有墨迹的样本数与窗口内观察到的翻转次数。
async function sampleUnderline(page: Page, range: TextRange): Promise<SampleResult> {
  return page.evaluate(
    async ({ target, sampleMs, intervalMs }) => {
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const inked = (): boolean => {
        const term = (window as any).__vibetermE2eXterm;
        const canvas = document.querySelector('.xterm canvas[data-layer="link"]');
        if (!term || !(canvas instanceof HTMLCanvasElement)) return false;
        const context = canvas.getContext('2d');
        if (!context) return false;
        const cell = term._core?._renderService?.dimensions?.css?.cell;
        const dpr = Math.max(1, globalThis.devicePixelRatio ?? 1);
        const w = Math.max(1, Math.round(Number(cell?.width ?? 0) * dpr));
        const h = Math.max(1, Math.round(Number(cell?.height ?? 0) * dpr));
        const data = context.getImageData(
          target.startCol * w,
          target.row * h,
          (target.endCol - target.startCol + 1) * w,
          h
        ).data;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
        return false;
      };

      const firstChar = (): string => {
        const term = (window as any).__vibetermE2eXterm;
        const buffer = term?.buffer.active;
        const text = buffer?.getLine(buffer.viewportY + target.row)?.translateToString(false);
        return text?.charAt(0) ?? '';
      };
      const empty = { present: 0, total: 0, flips: 0 };

      let deadline = performance.now() + 5000;
      while (!inked()) {
        if (performance.now() > deadline) return { appeared: false, flipping: false, ...empty };
        await sleep(intervalMs);
      }
      let last = firstChar();
      deadline = performance.now() + 5000;
      while (firstChar() === last) {
        if (performance.now() > deadline) return { appeared: true, flipping: false, ...empty };
        await sleep(10);
      }
      last = firstChar();

      let present = 0;
      let total = 0;
      let flips = 0;
      const end = performance.now() + sampleMs;
      while (performance.now() < end) {
        await sleep(intervalMs);
        total += 1;
        if (inked()) present += 1;
        const current = firstChar();
        if (current !== last) {
          flips += 1;
          last = current;
        }
      }
      return { appeared: true, flipping: true, present, total, flips };
    },
    { target: range, sampleMs: SAMPLE_MS, intervalMs: SAMPLE_INTERVAL_MS }
  );
}

test('terminal: 链接行行首每 100ms 改写时下划线保持可见', async ({ page, request }) => {
  const sessionName = `vibeterm-e2e-link-stable-${Date.now()}`;
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'vibeterm-e2e-lstable-')));
  createSinglePaneSession(sessionName);
  const deviceId = await createLocalDevice(request, sessionName, `e2e-link-stable-${Date.now()}`);

  try {
    await page.goto(`/devices/${deviceId}`);
    await waitForCanvasTerminal(page);

    // 先静默 0.6s 让下划线画出，再以 100ms 节奏交替改写第 0 列（与 URL 不相交），共约 8s；
    // 采样窗口从观察到第一次翻转开始，远在循环结束之前，finally 里杀掉会话即停。
    const script = join(sandbox, 'blink.sh');
    writeFileSync(
      script,
      [
        'clear',
        `printf '* ${URL}\\n'`,
        'sleep 0.6',
        'i=0',
        'while [ $i -lt 40 ]; do',
        "  printf '\\033[1;1H \\033[3;1H'; sleep 0.1",
        "  printf '\\033[1;1H*\\033[3;1H'; sleep 0.1",
        '  i=$((i+1))',
        'done',
      ].join('\n')
    );
    tmux(`send-keys -t ${sessionName} "sh ${script}" Enter`);

    const range = await waitText(page, URL);
    const result = await sampleUnderline(page, range);
    expect(result.appeared).toBe(true);
    expect(result.flipping).toBe(true);
    expect(result.flips).toBeGreaterThanOrEqual(4);
    expect(result.total).toBeGreaterThan(20);
    expect(result.present / result.total).toBeGreaterThanOrEqual(0.95);
  } finally {
    await request.delete(`/api/devices/${deviceId}`).catch(() => {});
    ensureCleanSession(sessionName);
    rmSync(sandbox, { recursive: true, force: true });
  }
});
