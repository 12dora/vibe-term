import { expect, test } from '@playwright/test';
import type { TerminalShortcutSettings } from '@vibeterm/shared';
import { createLocalDevice } from './helpers/device';
import { createTwoPaneSession, ensureCleanSession } from './helpers/tmux';
import { attachCanonicalCommandCollector } from './helpers/ws-borsh';

// 终端自定义快捷键编辑器：默认列表 / 实时预览 / 图标开关（苹果符号）/ 添加动作 / 保存生效。
test.use({ viewport: { width: 1024, height: 900 } });

test('terminal custom shortcuts: preview, icon toggle, add action, save persists', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-sc-${Date.now()}`;
  createTwoPaneSession(sessionName);
  const name = `e2e-sc-${Date.now()}`;
  const createRes = await request.post('/api/devices', {
    data: { name, type: 'local', session: sessionName, authMode: 'auto' },
  });
  expect(createRes.ok()).toBeTruthy();
  const { device } = (await createRes.json()) as { device: { id: string } };

  try {
    await page.goto(`/devices/${device.id}`);
    await expect(page.getByTestId('device-page')).toBeVisible();

    // 打开终端设置 Sheet（内含快捷键编辑器）
    await page.getByTestId('keyboard-behavior-open-button').click();
    await expect(page.getByTestId('keyboard-behavior-sheet')).toBeVisible();

    const editor = page.getByTestId('terminal-shortcuts-editor');
    await editor.scrollIntoViewIfNeeded();
    await expect(editor).toBeVisible();

    // 默认 12 项
    const list = page.getByTestId('shortcut-editor-list');
    await expect(list.locator('[data-testid^="shortcut-editor-row-"]')).toHaveCount(12);

    // 预览：文字模式 CTRL-C
    const preview = page.getByTestId('shortcut-preview');
    const previewCtrlC = preview.getByTestId('editor-shortcut-ctrl-c');
    await expect(previewCtrlC).toHaveText('CTRL-C');
    // action 按钮（paste）渲染为图标
    await expect(preview.getByTestId('editor-shortcut-paste').locator('svg')).toBeVisible();

    await editor.scrollIntoViewIfNeeded();
    await page.screenshot({ path: '/tmp/sc-text-mode.png' });

    // 切图标模式：send 类按键名 → 苹果符号
    await page.getByTestId('shortcut-use-icons').click();
    await expect(previewCtrlC).toHaveText('⌃C');
    await expect(preview.getByTestId('editor-shortcut-shift-enter')).toHaveText('⇧⏎');
    await expect(preview.getByTestId('editor-shortcut-shift-tab')).toHaveText('⇧⇥');
    await expect(preview.getByTestId('editor-shortcut-backspace')).toHaveText('⌫');
    await expect(preview.getByTestId('editor-shortcut-esc')).toHaveText('⎋');

    await editor.scrollIntoViewIfNeeded();
    await page.screenshot({ path: '/tmp/sc-icon-mode.png' });

    // 添加特殊动作：终端回到最下方
    await page.getByTestId('shortcut-add-action-scrollToBottom').click();
    await expect(list.locator('[data-testid^="shortcut-editor-row-"]')).toHaveCount(13);

    // 保存
    await page.getByTestId('shortcut-save').click();

    // 服务器读回：13 项 + useIcons 持久化
    await expect
      .poll(async () => {
        const res = await request.get('/api/settings/terminal-shortcuts');
        const json = (await res.json()) as { settings: { items: unknown[] } };
        return json.settings.items.length;
      })
      .toBe(13);
    const finalJson = (await (await request.get('/api/settings/terminal-shortcuts')).json()) as {
      settings: { useIcons: boolean };
    };
    expect(finalJson.settings.useIcons).toBe(true);
  } finally {
    await request.delete(`/api/devices/${device.id}`);
    ensureCleanSession(sessionName);
  }
});

test.describe('touch phone virtual shortcut keyboard', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

  test('pick chords, edit in place, save bytes without text focus or overflow', async ({
    page,
    request,
  }) => {
    const fetchSettings = async () =>
      (
        (await (await request.get('/api/settings/terminal-shortcuts')).json()) as {
          settings: TerminalShortcutSettings;
        }
      ).settings;
    const prior = await fetchSettings();
    const initialCount = prior.items.length;
    const sessionName = `vibeterm-e2e-sc-touch-${Date.now()}`;
    createTwoPaneSession(sessionName);
    const deviceId = await createLocalDevice(request, sessionName, `e2e-sc-touch-${Date.now()}`);
    const commands = attachCanonicalCommandCollector(page);
    const assertNoTextFocus = async () =>
      expect(
        await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          return Boolean(el && (/^(INPUT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable));
        })
      ).toBe(false);

    try {
      await page.goto(`/devices/${deviceId}`);
      await expect(page.getByTestId('device-page')).toBeVisible();
      await page.getByTestId('keyboard-behavior-open-button').tap();
      await expect(page.getByTestId('keyboard-behavior-sheet')).toBeVisible();
      await page.getByTestId('terminal-shortcuts-editor').scrollIntoViewIfNeeded();
      await expect(page.getByTestId('terminal-shortcuts-editor')).toBeVisible();
      const rows = page.locator(
        '[data-testid="shortcut-editor-list"] [data-testid^="shortcut-editor-row-"]'
      );
      await expect(rows).toHaveCount(initialCount);
      const capture = page.getByTestId('shortcut-capture-input');
      const keyboard = page.getByTestId('shortcut-keyboard');
      const ctrl = page.getByTestId('shortcut-keyboard-ctrl');
      const confirm = page.getByTestId('shortcut-keyboard-confirm');
      const pickCtrl = async (key: ReturnType<typeof page.locator>) => {
        if ((await ctrl.getAttribute('aria-pressed')) !== 'true') await ctrl.tap();
        await key.tap();
        await assertNoTextFocus();
        await confirm.tap();
        await expect(keyboard).toBeHidden();
      };

      await capture.scrollIntoViewIfNeeded();
      await capture.tap();
      await expect(keyboard).toBeVisible();
      await expect(page.getByTestId('shortcut-key-ArrowLeft')).toBeVisible();
      await assertNoTextFocus();
      expect(
        await page.evaluate(() => {
          const kb = document.querySelector('[data-testid="shortcut-keyboard"]');
          return {
            doc: document.documentElement.scrollWidth > window.innerWidth,
            kb: kb ? kb.scrollWidth > kb.clientWidth + 1 : true,
          };
        })
      ).toEqual({ doc: false, kb: false });

      await pickCtrl(page.getByTestId('shortcut-key-ArrowLeft'));
      await expect(rows).toHaveCount(initialCount + 1);
      await capture.scrollIntoViewIfNeeded();
      await capture.tap();
      await expect(keyboard).toBeVisible();
      await pickCtrl(page.locator('[data-testid="shortcut-key-d" i]').first());
      await expect(rows).toHaveCount(initialCount + 2);

      const editedId = (await rows.nth(initialCount + 1).getAttribute('data-testid'))?.replace(
        'shortcut-editor-row-',
        ''
      );
      expect(editedId).toBeTruthy();
      const editedLabel = page.getByTestId(`shortcut-editor-label-${editedId}`);
      const editedPayload = page.getByTestId(`shortcut-editor-payload-${editedId}`);
      const labelBefore = await editedLabel.inputValue();
      const payloadBefore = await editedPayload.inputValue();
      const editBtn = page.getByTestId(`shortcut-keyboard-edit-${editedId}`);
      await editBtn.scrollIntoViewIfNeeded();
      await editBtn.tap();
      await expect(keyboard).toBeVisible();
      await assertNoTextFocus();
      await page.getByTestId('shortcut-key-ArrowUp').tap();
      await expect(confirm).toBeEnabled();
      await keyboard.locator('[data-slot="sheet-close"]').tap();
      await expect(keyboard).toBeHidden();
      await expect(rows).toHaveCount(initialCount + 2);
      await expect(editedLabel).toHaveValue(labelBefore);
      await expect(editedPayload).toHaveValue(payloadBefore);
      await assertNoTextFocus();
      await editBtn.tap();
      await expect(keyboard).toBeVisible();
      await assertNoTextFocus();
      await expect(confirm).toBeDisabled();
      await pickCtrl(page.getByTestId('shortcut-key-ArrowRight'));
      await expect(rows).toHaveCount(initialCount + 2);
      await page.getByTestId('shortcut-save').scrollIntoViewIfNeeded();
      await page.getByTestId('shortcut-save').tap();
      await expect.poll(async () => (await fetchSettings()).items.length).toBe(initialCount + 2);
      const saved = await fetchSettings();
      expect(saved.useIcons).toBe(prior.useIcons);
      expect(saved.items.slice(0, initialCount).map((i) => i.id)).toEqual(
        prior.items.map((i) => i.id)
      );
      expect(saved.items.slice(initialCount).map((i) => i.payload)).toEqual([
        '\x1b[1;5D',
        '\x1b[1;5C',
      ]);

      const sheet = page.getByTestId('keyboard-behavior-sheet');
      const sheetClose = sheet.locator('[data-slot="sheet-close"]');
      await sheetClose.scrollIntoViewIfNeeded();
      await sheetClose.tap();
      await expect(sheet).toBeHidden();

      const barButton = page
        .getByTestId('terminal-shortcuts-row')
        .getByTestId(`terminal-shortcut-${editedId}`);
      await barButton.scrollIntoViewIfNeeded();
      await expect(barButton).toBeVisible();
      await expect(barButton).toBeEnabled({ timeout: 20_000 });
      await expect(barButton).toHaveAttribute('title', 'CTRL-→');
      await expect(barButton).toHaveText(saved.useIcons ? '⌃→' : 'CTRL-→');

      await barButton.tap();
      await expect
        .poll(() =>
          commands.inputs.some(
            (input) => input.deviceId === deviceId && input.data.toString('utf8') === '\x1b[1;5C'
          )
        )
        .toBe(true);
    } finally {
      await request.patch('/api/settings/terminal-shortcuts', {
        data: { items: prior.items, useIcons: prior.useIcons },
      });
      await request.delete(`/api/devices/${deviceId}`);
      ensureCleanSession(sessionName);
    }
  });
});
