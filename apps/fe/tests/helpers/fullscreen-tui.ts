import { fileURLToPath } from 'node:url';
import { type Page, expect } from '@playwright/test';
import { getPaneSize, tmux } from './tmux';

const TUI_SCRIPT = fileURLToPath(new URL('../fixtures/fullscreen-tui.py', import.meta.url));

/** 替身首行的标记，只出现在备用屏里（启动命令行不含它）。 */
export const FULLSCREEN_TUI_MARKER = 'FULLSCREEN_TUI_READY';

async function expectAlternateScreen(paneId: string, on: '0' | '1'): Promise<void> {
  await expect
    .poll(() => tmux(`display-message -p -t ${paneId} '#{alternate_on}'`), { timeout: 20_000 })
    .toBe(on);
}

/**
 * 在 pane 的 shell 里启动全屏 TUI 并等它进入备用屏。启动前不要先发 C-c「清空输入行」：
 * pane 的登录 shell 可能还没 exec 成交互 shell，SIGINT 会直接杀掉它，pane 随之消失。
 */
export async function launchFullscreenTui(paneId: string): Promise<void> {
  tmux(`send-keys -t ${paneId} -l "python3 '${TUI_SCRIPT}'"`);
  tmux(`send-keys -t ${paneId} C-m`);
  await expectAlternateScreen(paneId, '1');
}

export async function exitFullscreenTui(paneId: string): Promise<void> {
  tmux(`send-keys -t ${paneId} -l q`);
  await expectAlternateScreen(paneId, '0');
}

/**
 * 打开 pane 页并等尺寸稳定：tmux 已按浏览器视口重排、焦点终端也跟到同一网格。
 * 全屏 TUI 要在这之后启动，否则按新尺寸重绘的输出可能先于布局到达浏览器，画面错行。
 */
export async function openSettledPane(page: Page, path: string, paneId: string): Promise<void> {
  const initial = getPaneSize(paneId);
  await page.goto(path);
  await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(
      async () => {
        const grid = await page.evaluate(() => {
          const term = (window as any).__vibetermE2eXterm;
          return term ? { cols: term.cols, rows: term.rows } : null;
        });
        const size = getPaneSize(paneId);
        const resized = size.cols !== initial.cols || size.rows !== initial.rows;
        return resized && grid?.cols === size.cols && grid?.rows === size.rows;
      },
      { timeout: 20_000 }
    )
    .toBe(true);
}
