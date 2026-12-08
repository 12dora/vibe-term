import { type APIRequestContext, type Page, expect, test } from '@playwright/test';
import {
  createSinglePaneSession,
  createTwoWindowSession,
  ensureCleanSession,
  tmux,
} from './helpers/tmux';

// 本页选中的 window/pane 只随本页用户操作变化：其他客户端（别的标签页、手机、CLI）
// 改 tmux 的 active window/pane 不得改写本页路由，本页也不得把 tmux active 抢回来；
// 只有路由目标被确认销毁时才回落到幸存 pane。

test.use({ viewport: { width: 1280, height: 800 } });

async function createDevice(
  request: APIRequestContext,
  sessionName: string,
  name: string
): Promise<string> {
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = (await createRes.json()) as { device: { id: string } };
  return created.device.id;
}

function routedPane(page: Page): { windowId: string; paneId: string } | null {
  const match = /\/windows\/([^/]+)\/panes\/([^/?#]+)/.exec(new URL(page.url()).pathname);
  if (!match) return null;
  return { windowId: decodeURIComponent(match[1]!), paneId: decodeURIComponent(match[2]!) };
}

function visiblePane(page: Page) {
  return page.locator('[data-testid="terminal-keep-alive-pane"][data-visible]');
}

test('tmux active changed by another client does not move the page; confirmed close falls back', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-no-follow-${Date.now()}`;
  const { paneIds, windowIds } = createTwoWindowSession(sessionName);
  const paneA = paneIds[0]!;
  const paneB = paneIds[1]!;
  const winA = windowIds[0]!;
  const winB = windowIds[1]!;

  const deviceId = await createDevice(request, sessionName, `e2e-no-follow-${Date.now()}`);

  try {
    await page.goto(`/devices/${deviceId}/windows/${winA}/panes/${encodeURIComponent(paneA)}`);
    await expect(page.getByTestId('device-page')).toBeVisible();
    await expect(visiblePane(page)).toHaveAttribute('data-pane-id', paneA, { timeout: 20_000 });
    // 本页自己的 select 已落到 tmux
    await expect
      .poll(() => tmux(`display-message -p -t ${sessionName} '#{pane_id}'`), { timeout: 10_000 })
      .toBe(paneA);

    // 模拟另一个客户端切到 window B
    tmux(`select-window -t ${winB}`);
    tmux(`select-pane -t ${paneB}`);
    await page.waitForTimeout(3_000);

    expect(routedPane(page)).toEqual({ windowId: winA, paneId: paneA });
    await expect(visiblePane(page)).toHaveAttribute('data-pane-id', paneA);
    // 本页也没有把 tmux active 抢回 A
    expect(tmux(`display-message -p -t ${sessionName} '#{pane_id}'`)).toBe(paneB);

    // 从外部杀掉 A 所在的唯一 pane（window A 随之销毁）：本页回落到幸存的 B
    tmux(`kill-pane -t ${paneA}`);
    await expect
      .poll(() => routedPane(page), { timeout: 10_000 })
      .toEqual({ windowId: winB, paneId: paneB });
    await expect(visiblePane(page)).toHaveAttribute('data-pane-id', paneB, { timeout: 20_000 });
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});

test('own split moves the page to the new pane; an outside select back does not move it', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-own-split-${Date.now()}`;
  const { paneId: paneA, windowId } = createSinglePaneSession(sessionName);
  const deviceId = await createDevice(request, sessionName, `e2e-own-split-${Date.now()}`);

  try {
    await page.goto(`/devices/${deviceId}/windows/${windowId}/panes/${encodeURIComponent(paneA)}`);
    await expect(page.getByTestId('device-page')).toBeVisible();
    await expect(visiblePane(page)).toHaveAttribute('data-pane-id', paneA, { timeout: 20_000 });

    await page.getByTestId('split-right-button').click();
    await expect
      .poll(() => tmux(`list-panes -t ${windowId} -F '#{pane_id}'`).split(/\r?\n/).length, {
        timeout: 15_000,
      })
      .toBe(2);
    const paneB = tmux(`list-panes -t ${windowId} -F '#{pane_id}'`)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((id) => id && id !== paneA)!;

    // 路由按 id 差集跳到本页新建的 pane
    await expect
      .poll(() => routedPane(page), { timeout: 10_000 })
      .toEqual({ windowId, paneId: paneB });

    // 本页对新 pane 的 select 落地后，外部再把 tmux active 切回旧 pane：本页停在新 pane
    await expect
      .poll(() => tmux(`display-message -p -t ${sessionName} '#{pane_id}'`), { timeout: 10_000 })
      .toBe(paneB);
    await page.waitForTimeout(1_000);
    tmux(`select-pane -t ${paneA}`);
    await page.waitForTimeout(3_000);
    expect(routedPane(page)).toEqual({ windowId, paneId: paneB });
    expect(tmux(`display-message -p -t ${sessionName} '#{pane_id}'`)).toBe(paneA);
  } finally {
    await request.delete(`/api/devices/${deviceId}`);
    ensureCleanSession(sessionName);
  }
});
