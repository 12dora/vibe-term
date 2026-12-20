import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type APIRequestContext, type Page, expect, test } from '@playwright/test';
import { createLocalDevice, focusTerminal } from './helpers/device';
import { E2E_TMUX_SOCKET, ensureCleanSession, tmux } from './helpers/tmux';

// alt 屏应用没开鼠标上报时，滚轮/触控板不得被转成方向键（codex 等 REPL 会拿去翻输入历史），
// 即使应用请求了 DEC 1007；开了鼠标上报的应用照常收到 SGR 滚轮报告。
// 用 `cat -v` 当探针：tty 回显会把收到的 ESC 序列可见地打在屏上（^[[A / ^[[<64;…）。

const ARROW_ECHO_RE = /\^\[[[O][AB]/;
const SGR_WHEEL_ECHO_RE = /\^\[\[<6[45];\d+;\d+M/;
const SGR_ORIGIN_WHEEL_ECHO_RE = /\^\[\[<6[45];1;1M/;
const WHEEL_MARKER = 'WHEEL_DONE_MARKER';

function createProbeSession(
  sessionName: string,
  enterModes: string
): { paneId: string; windowId: string } {
  ensureCleanSession(sessionName);
  const command = `printf '${enterModes}'; cat -v`;
  tmux(`new-session -d -s ${sessionName} -x 120 -y 40 "${command}"`);
  const paneId = tmux(`display-message -p -t ${sessionName} '#{pane_id}'`);
  const windowId = tmux(`display-message -p -t ${sessionName}:0 '#{window_id}'`);
  return { paneId, windowId };
}

function capturePane(paneId: string): string {
  return tmux(`capture-pane -p -t ${paneId}`);
}

async function waitFeAltScreen(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const modes = (window as any).__vibetermE2eTerminal?.exportModeSnapshot?.();
          return Boolean(modes && (modes.altScreen1047 || modes.altScreen1049));
        }),
      { timeout: 20_000 }
    )
    .toBe(true);
}

async function wheelOverTerminal(page: Page): Promise<void> {
  const box = await page.locator('.xterm-screen').first().boundingBox();
  expect(box).toBeTruthy();
  if (!box) return;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (const deltaY of [-240, 240, -120, 120]) {
    await page.mouse.wheel(0, deltaY);
  }
}

async function trackWheelDefaultPrevented(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as any).__wheelDefaultPrevented = [];
    window.addEventListener('wheel', (event) => {
      (window as any).__wheelDefaultPrevented.push(event.defaultPrevented);
    });
  });
}

test('desktop: wheel on alt screen without mouse reporting sends no arrow keys even with 1007 on', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-wheel-alt-${Date.now()}`;
  let deviceId: string | undefined;

  try {
    const { paneId, windowId } = createProbeSession(sessionName, '\\033[?1049h\\033[?1007h');
    await expect
      .poll(() => tmux(`display-message -p -t ${paneId} '#{alternate_on}'`), { timeout: 20_000 })
      .toBe('1');
    deviceId = await createLocalDevice(request, sessionName);
    await page.goto(`/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(paneId)}`);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await waitFeAltScreen(page);
    await trackWheelDefaultPrevented(page);
    await focusTerminal(page);

    await wheelOverTerminal(page);

    // 标记从浏览器键入，与滚轮字节走同一条 浏览器→WS→gateway 通道、保序到达：
    // 它回显出来，说明此前任何滚轮产生的字节都已被 cat 回显过
    await page.keyboard.type(WHEEL_MARKER);
    await expect.poll(() => capturePane(paneId), { timeout: 10_000 }).toContain(WHEEL_MARKER);
    expect(capturePane(paneId)).not.toMatch(ARROW_ECHO_RE);

    const prevented = await page.evaluate(() => (window as any).__wheelDefaultPrevented);
    expect(prevented.length).toBeGreaterThan(0);
    expect(prevented.every(Boolean)).toBe(true);
  } finally {
    if (deviceId) await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: wheel on alt screen with mouse reporting still reaches the app as SGR reports', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-wheel-mouse-${Date.now()}`;
  let deviceId: string | undefined;

  try {
    const { paneId, windowId } = createProbeSession(
      sessionName,
      '\\033[?1049h\\033[?1000h\\033[?1006h'
    );
    await expect
      .poll(() => tmux(`display-message -p -t ${paneId} '#{mouse_standard_flag}'`), {
        timeout: 20_000,
      })
      .toBe('1');
    deviceId = await createLocalDevice(request, sessionName);
    await page.goto(`/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(paneId)}`);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await waitFeAltScreen(page);
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as any).__vibetermE2eTerminal?.exportModeSnapshot?.()?.mouseNormal ?? false
          ),
        { timeout: 15_000 }
      )
      .toBe(true);

    await wheelOverTerminal(page);

    await expect.poll(() => capturePane(paneId), { timeout: 10_000 }).toMatch(SGR_WHEEL_ECHO_RE);
    expect(capturePane(paneId)).not.toMatch(ARROW_ECHO_RE);
  } finally {
    if (deviceId) await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

function parseSgrReports(paneId: string): Array<{ button: number; col: number; row: number }> {
  const output = tmux(`capture-pane -p -J -t ${paneId}`);
  return [...output.matchAll(/\^\[\[<(\d+);(\d+);(\d+)M/g)].map((m) => ({
    button: Number(m[1]),
    col: Number(m[2]),
    row: Number(m[3]),
  }));
}

async function withCodexProbe(
  page: Page,
  request: APIRequestContext,
  sessionPrefix: string,
  run: (ctx: {
    paneId: string;
    box: { x: number; y: number; width: number; height: number };
    cols: number;
    rows: number;
  }) => Promise<void>
): Promise<void> {
  const sessionName = `${sessionPrefix}-${Date.now()}`;
  let deviceId: string | undefined;
  let tempDir: string | undefined;

  try {
    tempDir = mkdtempSync(join(tmpdir(), 'vibeterm-e2e-codex-'));
    const codexBin = join(tempDir, 'codex');
    // shell 内置 read 依赖 tty 回显，且直接运行 /bin/sh 副本可保留 codex 进程名
    copyFileSync('/bin/sh', codexBin);
    chmodSync(codexBin, 0o755);

    ensureCleanSession(sessionName);
    execFileSync('tmux', [
      '-L',
      E2E_TMUX_SOCKET,
      'new-session',
      '-d',
      '-s',
      sessionName,
      '-x',
      '120',
      '-y',
      '40',
      codexBin,
      '-c',
      "printf '\\033[?1049h'; while IFS= read -r line; do :; done",
    ]);
    const paneId = tmux(`display-message -p -t ${sessionName} '#{pane_id}'`);
    const windowId = tmux(`display-message -p -t ${sessionName}:0 '#{window_id}'`);

    await expect
      .poll(
        () => {
          const [alt, cmd, ...mouse] = tmux(
            `display-message -p -t ${paneId} '#{alternate_on}\t#{pane_current_command}\t#{mouse_standard_flag}\t#{mouse_button_flag}\t#{mouse_all_flag}'`
          ).split('\t');
          return `${alt}:${basename(cmd ?? '')}:${mouse.join(',')}`;
        },
        { timeout: 20_000 }
      )
      .toBe('1:codex:0,0,0');

    deviceId = await createLocalDevice(request, sessionName);
    await page.goto(`/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(paneId)}`);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await waitFeAltScreen(page);

    const box = await page.locator('.xterm-screen').first().boundingBox();
    expect(box).toBeTruthy();
    if (!box) return;

    const { cols, rows } = await page.evaluate(() => {
      const { cols, rows } = (window as any).__vibetermE2eTerminal;
      return { cols: cols as number, rows: rows as number };
    });

    await run({ paneId, box, cols, rows });

    const output = tmux(`capture-pane -p -J -t ${paneId}`);
    expect(output).not.toMatch(SGR_ORIGIN_WHEEL_ECHO_RE);
    expect(output).not.toMatch(ARROW_ECHO_RE);
  } finally {
    if (deviceId) await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

test('desktop: wheel on codex alt screen without mouse reporting emits SGR wheel reports at pointer coordinates', async ({
  page,
  request,
}) => {
  await withCodexProbe(
    page,
    request,
    'vibeterm-e2e-wheel-codex',
    async ({ paneId, box, cols, rows }) => {
      for (const [fraction, deltaY, button] of [
        [0.3, -40, 64],
        [0.65, 40, 65],
      ] as const) {
        await page.mouse.move(box.x + box.width * fraction, box.y + box.height * fraction);
        await page.mouse.wheel(0, deltaY);
        await page.mouse.wheel(0, deltaY);

        const expectedCol = Math.round(fraction * cols);
        const expectedRow = Math.round(fraction * rows);
        await expect
          .poll(
            () =>
              parseSgrReports(paneId).filter(
                (r) =>
                  r.button === button &&
                  Math.abs(r.col - expectedCol) <= 2 &&
                  Math.abs(r.row - expectedRow) <= 2
              ).length,
            { timeout: 10_000 }
          )
          .toBeGreaterThanOrEqual(2);
      }
    }
  );
});

test.describe('mobile: codex alt screen touch scroll', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('mobile: touch swipe on codex alt screen without mouse reporting emits 64/65 SGR at non-origin coordinates', async ({
    page,
    request,
  }) => {
    await withCodexProbe(
      page,
      request,
      'vibeterm-e2e-touch-codex',
      async ({ paneId, box, cols, rows }) => {
        const cdp = await page.context().newCDPSession(page);
        for (const [xFraction, yFrom, yTo, button] of [
          [0.4, 0.25, 0.65, 64],
          [0.94, 0.7, 0.3, 65],
        ] as const) {
          const x = box.x + box.width * xFraction;
          const startY = box.y + box.height * yFrom;
          const endY = box.y + box.height * yTo;
          const steps = 8;
          for (let step = 0; step <= steps; step += 1) {
            await cdp.send('Input.dispatchTouchEvent', {
              type: step === 0 ? 'touchStart' : 'touchMove',
              touchPoints: [{ x, y: startY + ((endY - startY) * step) / steps }],
            });
          }
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: [],
          });

          const expectedCol = Math.round(xFraction * cols);
          const minRow = Math.max(2, Math.floor(Math.min(yFrom, yTo) * rows) - 1);
          const maxRow = Math.ceil(Math.max(yFrom, yTo) * rows) + 1;
          await expect
            .poll(
              () =>
                new Set(
                  parseSgrReports(paneId)
                    .filter(
                      (r) =>
                        r.button === button &&
                        r.col > 1 &&
                        r.row > 1 &&
                        Math.abs(r.col - expectedCol) <= 2 &&
                        r.row >= minRow &&
                        r.row <= maxRow
                    )
                    .map((r) => r.row)
                ).size,
              { timeout: 10_000 }
            )
            .toBeGreaterThanOrEqual(2);
        }

        expect(tmux(`capture-pane -p -J -t ${paneId}`)).not.toMatch(/\^\[\[<0;\d+;\d+[Mm]/);
      }
    );
  });
});
