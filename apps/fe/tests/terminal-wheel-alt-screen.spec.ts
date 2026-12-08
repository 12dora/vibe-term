import { type Page, expect, test } from '@playwright/test';
import { createLocalDevice, focusTerminal } from './helpers/device';
import { ensureCleanSession, tmux } from './helpers/tmux';

// alt 屏应用没开鼠标上报时，滚轮/触控板不得被转成方向键（codex 等 REPL 会拿去翻输入历史），
// 即使应用请求了 DEC 1007；开了鼠标上报的应用照常收到 SGR 滚轮报告。
// 用 `cat -v` 当探针：tty 回显会把收到的 ESC 序列可见地打在屏上（^[[A / ^[[<64;…）。

const ARROW_ECHO_RE = /\^\[[[O][AB]/;
const SGR_WHEEL_ECHO_RE = /\^\[\[<6[45];\d+;\d+M/;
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
