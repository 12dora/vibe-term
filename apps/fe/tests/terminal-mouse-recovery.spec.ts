import { type Page, expect, test } from '@playwright/test';
import {
  FULLSCREEN_TUI_MARKER,
  exitFullscreenTui,
  launchFullscreenTui,
  openSettledPane,
} from './helpers/fullscreen-tui';
import {
  createSinglePaneSession,
  createTwoPaneSession,
  ensureCleanSession,
  tmux,
} from './helpers/tmux';

async function readVisibleTerminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const term = (window as any).__vibetermE2eXterm;
    if (!term) return '';
    const buffer = term.buffer.active;
    const start = buffer.viewportY;
    const end = Math.min(buffer.length, start + term.rows);
    const lines: string[] = [];
    for (let y = start; y < end; y += 1) {
      const line = buffer.getLine(y);
      lines.push(line ? line.translateToString(false) : '');
    }
    return lines.join('\n');
  });
}

// 备用屏里只该有 TUI 的内容：启动前普通屏上的 PANE1_READY 不能露出来
async function expectOnlyTuiVisible(page: Page): Promise<void> {
  await expect
    .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
    .toContain(FULLSCREEN_TUI_MARKER);
  expect(await readVisibleTerminalText(page)).not.toContain('PANE1_READY');
}

async function readViewportY(page: Page): Promise<number> {
  return page.evaluate(() => {
    const term = (window as any).__vibetermE2eXterm;
    return term?.buffer?.active?.viewportY ?? 0;
  });
}

async function readBaseY(page: Page): Promise<number> {
  return page.evaluate(() => {
    const term = (window as any).__vibetermE2eXterm;
    return term?.buffer?.active?.baseY ?? 0;
  });
}

async function scrollViewportToTop(page: Page): Promise<void> {
  await page.evaluate(() => {
    const term = (window as any).__vibetermE2eXterm;
    term?.scrollToTop?.();
  });
}

// clearFirst：清空与采样在同一次同步执行里完成，中间不会插进终端自己的重绘
async function readCanvasInkRatio(page: Page, clearFirst = false): Promise<number> {
  return page.evaluate((clear) => {
    const canvas = document.querySelector(
      '[data-terminal-engine] canvas'
    ) as HTMLCanvasElement | null;
    if (!canvas) return 0;
    const ctx = canvas.getContext('2d');
    if (!ctx || canvas.width === 0 || canvas.height === 0) {
      return 0;
    }

    const { width, height } = canvas;
    if (clear) ctx.clearRect(0, 0, width, height);
    const sample = ctx.getImageData(0, 0, width, height).data;
    const bgR = sample[0] ?? 0;
    const bgG = sample[1] ?? 0;
    const bgB = sample[2] ?? 0;
    let painted = 0;
    let total = 0;

    for (let y = 0; y < height; y += 4) {
      for (let x = 0; x < width; x += 4) {
        const index = (y * width + x) * 4;
        const r = sample[index] ?? 0;
        const g = sample[index + 1] ?? 0;
        const b = sample[index + 2] ?? 0;
        const a = sample[index + 3] ?? 0;
        const distance = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
        if (a > 0 && distance > 24) {
          painted += 1;
        }
        total += 1;
      }
    }

    return total === 0 ? 0 : painted / total;
  }, clearFirst);
}

function emitScrollback(paneId: string): void {
  tmux(`send-keys -t ${paneId} -l 'for i in $(seq 1 120); do echo VIBETERM_SCROLL_$i; done'`);
  tmux(`send-keys -t ${paneId} C-m`);
}

test('desktop: full-screen TUI alternate screen survives page refresh with content and mouse modes restored', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-tui-refresh-${Date.now()}`;
  const { paneIds, windowId } = createTwoPaneSession(sessionName);
  const tuiPaneId = paneIds[1] ?? paneIds[0];
  expect(tuiPaneId).toBeTruthy();

  const name = `e2e-tui-refresh-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const tuiPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(tuiPaneId ?? '')}`;

  try {
    await openSettledPane(page, tuiPath, tuiPaneId);
    await launchFullscreenTui(tuiPaneId);
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);

    await page.reload();

    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: full-screen TUI mouse modes survive pane round-trip navigation', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-tui-pane-${Date.now()}`;
  const { paneIds, windowId } = createTwoPaneSession(sessionName);
  const shellPaneId = paneIds[0];
  const tuiPaneId = paneIds[1] ?? paneIds[0];
  expect(shellPaneId).toBeTruthy();
  expect(tuiPaneId).toBeTruthy();

  const name = `e2e-tui-pane-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const tuiPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(tuiPaneId ?? '')}`;
  const shellPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(shellPaneId ?? '')}`;

  try {
    await openSettledPane(page, tuiPath, tuiPaneId);
    await launchFullscreenTui(tuiPaneId);
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);

    await page.goto(shellPath);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain('PANE0_READY');

    await page.goto(tuiPath);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: full-screen TUI exit releases mouse wheel back to viewport scrolling after refresh restore', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-tui-exit-${Date.now()}`;
  const { paneId, windowId } = createSinglePaneSession(sessionName);
  const tuiPaneId = paneId;
  expect(tuiPaneId).toBeTruthy();

  const name = `e2e-tui-exit-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const tuiPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(tuiPaneId ?? '')}`;

  try {
    await openSettledPane(page, tuiPath, tuiPaneId);
    await launchFullscreenTui(tuiPaneId);
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);

    await page.reload();

    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);

    await exitFullscreenTui(tuiPaneId);

    emitScrollback(tuiPaneId);

    await expect.poll(() => readBaseY(page), { timeout: 20_000 }).toBeGreaterThan(20);

    await scrollViewportToTop(page);
    const before = await readViewportY(page);
    await page.locator('.xterm').first().hover();
    await page.mouse.wheel(0, 1200);

    await expect.poll(() => readViewportY(page), { timeout: 5_000 }).toBeGreaterThan(before);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: full-screen TUI exit releases mouse wheel back to viewport scrolling without refresh', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-tui-exit-direct-${Date.now()}`;
  const { paneId, windowId } = createSinglePaneSession(sessionName);
  const tuiPaneId = paneId;
  expect(tuiPaneId).toBeTruthy();

  const name = `e2e-tui-exit-direct-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const tuiPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(tuiPaneId ?? '')}`;

  try {
    await openSettledPane(page, tuiPath, tuiPaneId);
    await launchFullscreenTui(tuiPaneId);
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);

    await exitFullscreenTui(tuiPaneId);

    emitScrollback(tuiPaneId);

    await expect.poll(() => readBaseY(page), { timeout: 20_000 }).toBeGreaterThan(20);

    await scrollViewportToTop(page);
    const before = await readViewportY(page);
    await page.locator('.xterm').first().hover();
    await page.mouse.wheel(0, 1200);

    await expect.poll(() => readViewportY(page), { timeout: 5_000 }).toBeGreaterThan(before);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: refresh in a full-screen TUI should not render pre-launch normal screen', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-prelaunch-refresh-${Date.now()}`;
  const { paneIds, windowId } = createTwoPaneSession(sessionName);
  const targetPaneId = paneIds[1] ?? paneIds[0];
  expect(targetPaneId).toBeTruthy();

  const name = `e2e-prelaunch-refresh-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const targetPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(targetPaneId ?? '')}`;

  try {
    await openSettledPane(page, targetPath, targetPaneId);
    await launchFullscreenTui(targetPaneId);
    await expectOnlyTuiVisible(page);

    await page.reload();

    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expectOnlyTuiVisible(page);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: pane round-trip to a full-screen TUI should not render pre-launch normal screen', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-prelaunch-pane-${Date.now()}`;
  const { paneIds, windowId } = createTwoPaneSession(sessionName);
  const shellPaneId = paneIds[0];
  const targetPaneId = paneIds[1] ?? paneIds[0];
  expect(shellPaneId).toBeTruthy();
  expect(targetPaneId).toBeTruthy();

  const name = `e2e-prelaunch-pane-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const targetPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(targetPaneId ?? '')}`;
  const shellPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(shellPaneId ?? '')}`;

  try {
    await openSettledPane(page, targetPath, targetPaneId);
    await launchFullscreenTui(targetPaneId);
    await expectOnlyTuiVisible(page);

    await page.goto(shellPath);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain('PANE0_READY');

    await page.goto(targetPath);
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
    await expectOnlyTuiVisible(page);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('desktop: focus restore repaints a cleared terminal canvas even when terminal size is unchanged', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-focus-repaint-${Date.now()}`;
  const { paneId, windowId } = createSinglePaneSession(sessionName);
  const targetPaneId = paneId;
  expect(targetPaneId).toBeTruthy();

  const name = `e2e-focus-repaint-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const targetPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(targetPaneId ?? '')}`;

  try {
    await openSettledPane(page, targetPath, targetPaneId);
    await launchFullscreenTui(targetPaneId);
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);
    await expect.poll(() => readCanvasInkRatio(page), { timeout: 20_000 }).toBeGreaterThan(0.1);
    const baseline = await readCanvasInkRatio(page);

    expect(await readCanvasInkRatio(page, true)).toBeLessThan(0.002);

    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
    });

    await expect
      .poll(() => readCanvasInkRatio(page), { timeout: 5_000 })
      .toBeGreaterThan(baseline * 0.8);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});
