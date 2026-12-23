import { type Page, expect, test } from '@playwright/test';
import {
  FULLSCREEN_TUI_MARKER,
  launchFullscreenTui,
  openSettledPane,
} from './helpers/fullscreen-tui';
import { createTwoPaneSession, ensureCleanSession } from './helpers/tmux';
import {
  KIND,
  attachCanonicalCommandCollector,
  decodeEnvelope,
  isGatewayWsUrl,
} from './helpers/ws-borsh';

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

test('desktop: sidebar new-window click does not inject SGR mouse sequences into pty', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-sidebar-no-inject-${Date.now()}`;
  const { paneIds, windowId } = createTwoPaneSession(sessionName);
  const tuiPaneId = paneIds[1] ?? paneIds[0];
  expect(tuiPaneId).toBeTruthy();

  const name = `e2e-sidebar-no-inject-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  const deviceId = created.device.id;
  const tuiPath = `/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(tuiPaneId ?? '')}`;

  // 终端输入走 canonical TerminalInput：侧栏点击不得把 SGR 鼠标序列灌进 pty
  const commands = attachCanonicalCommandCollector(page);
  const sgrInjections = (): string[] =>
    commands.inputs
      .map((input) => input.data.toString('binary'))
      .filter((text) => text.includes('\x1b[<'));
  let createWindowSent = 0;

  page.on('websocket', (ws) => {
    if (!isGatewayWsUrl(ws.url())) return;
    ws.on('framesent', ({ payload }) => {
      const envelope = decodeEnvelope(payload as Buffer);
      if (!envelope) return;
      if (envelope.kind === KIND.TMUX_CREATE_WINDOW) {
        createWindowSent += 1;
      }
    });
  });

  try {
    await openSettledPane(page, tuiPath, tuiPaneId);
    await launchFullscreenTui(tuiPaneId);
    await expect
      .poll(() => readVisibleTerminalText(page), { timeout: 20_000 })
      .toContain(FULLSCREEN_TUI_MARKER);

    await page.waitForTimeout(500);
    commands.reset();

    const createButton = page.locator(`[data-testid="window-create-${deviceId}"]`);
    await expect(createButton).toBeVisible();
    await createButton.click();

    await expect.poll(() => createWindowSent, { timeout: 5_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(300);

    const injected = sgrInjections();
    expect(injected, `unexpected SGR injections: ${JSON.stringify(injected)}`).toEqual([]);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});
