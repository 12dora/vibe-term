import { expect, test } from '@playwright/test';
import { createLocalDevice } from './helpers/device';
import { revealDevice } from './helpers/devices-page';
import { createSinglePaneSession, ensureCleanSession } from './helpers/tmux';

test('devices: SSH Config field only appears for configRef auth mode (ui)', async ({ page }) => {
  await page.goto('/devices');
  await expect(page.getByTestId('devices-page')).toBeVisible();

  await page.getByTestId('devices-add').click();
  await page.getByTestId('devices-add-to-self').click();
  await expect(page.getByTestId('device-dialog')).toBeVisible();

  // 切换到 SSH 远程设备类型（默认认证方式落到 agent，非 configRef）
  await page.getByTestId('device-type-select').click();
  await page.getByRole('option', { name: 'SSH Remote Device', exact: true }).click();

  const sshConfigInput = page.getByTestId('device-ssh-config-ref-input');
  // 默认（agent）模式下 SSH Config 输入框不应出现
  await expect(sshConfigInput).toHaveCount(0);

  // 切换认证方式为 SSH Config，输入框出现
  await page.getByTestId('device-auth-mode-select').click();
  await page.getByRole('option', { name: 'SSH Config', exact: true }).click();
  await expect(sshConfigInput).toBeVisible();

  // 切回 SSH Agent，输入框再次消失（避免残留 sshConfigRef 被提交）
  await page.getByTestId('device-auth-mode-select').click();
  await page.getByRole('option', { name: 'SSH Agent', exact: true }).click();
  await expect(sshConfigInput).toHaveCount(0);
});

test('devices: create/edit/delete local device (ui)', async ({ page }) => {
  const initialName = `e2e-local-${Date.now()}`;
  const updatedName = `${initialName}-updated`;

  await page.goto('/devices');
  await expect(page.getByTestId('devices-page')).toBeVisible();

  await page.getByTestId('devices-add').click();
  await page.getByTestId('devices-add-to-self').click();
  await expect(page.getByTestId('device-dialog')).toBeVisible();

  await page.getByTestId('device-name-input').fill(initialName);
  const created = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      new URL(res.url()).pathname === '/api/devices' &&
      res.ok()
  );
  await page.getByTestId('device-dialog-save').click();
  const { device } = (await (await created).json()) as { device: { id: string } };
  const deviceId = device.id;
  await expect(page.getByTestId('device-dialog')).toHaveCount(0);

  const createdCard = await revealDevice(page, deviceId);
  await expect(createdCard).toHaveAttribute('data-device-name', initialName);

  // 卡片上的「打开」入口指向设备页
  const connectLink = createdCard.locator(`[data-testid="device-card-open-${deviceId}"]`);
  await expect(connectLink).toBeVisible();
  await expect(connectLink).toHaveAttribute('href', `/devices/${deviceId}`);

  await createdCard.locator(`[data-testid="device-card-actions-${deviceId}"]`).click();
  await page.getByTestId(`device-card-edit-${deviceId}`).click();
  await expect(page.getByTestId('device-dialog')).toBeVisible();
  await page.getByTestId('device-name-input').fill(updatedName);
  await page.getByTestId('device-dialog-save').click();

  await expect(page.getByTestId('device-dialog')).toHaveCount(0);

  const updatedCard = await revealDevice(page, deviceId);
  await expect(updatedCard).toHaveAttribute('data-device-name', updatedName);
  await updatedCard.locator(`[data-testid="device-card-actions-${deviceId}"]`).click();
  await page.getByTestId(`device-card-delete-${deviceId}`).click();

  const dialog = page.locator('[data-slot="alert-dialog-content"]');
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-slot="alert-dialog-action"]').click();

  await expect(page.getByTestId(`device-chip-${deviceId}`)).toHaveCount(0);
  await expect(updatedCard).toHaveCount(0);
});

test('devices: card connect entry navigates to the device page', async ({ page, request }) => {
  const sessionName = `vibeterm-e2e-devices-connect-${Date.now()}`;
  createSinglePaneSession(sessionName);
  let deviceId: string | undefined;

  try {
    deviceId = await createLocalDevice(request, sessionName, `e2e-devices-connect-${Date.now()}`);

    await page.goto('/devices');
    await expect(page.getByTestId('devices-page')).toBeVisible();

    const card = await revealDevice(page, deviceId);
    const connectLink = card.getByTestId(`device-card-open-${deviceId}`);
    await expect(connectLink).toBeVisible();
    await expect(connectLink).toHaveAttribute('href', `/devices/${deviceId}`);

    await connectLink.click();
    await expect(page).toHaveURL(`/devices/${deviceId}`);
    await expect(page.getByTestId('device-page')).toBeVisible();
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
  } finally {
    if (deviceId) {
      await request.delete(`/api/devices/${deviceId}`).catch(() => undefined);
    }
    ensureCleanSession(sessionName);
  }
});

test('devices: a window chip opens that window, organize mode lists sortable rows', async ({
  page,
  request,
}) => {
  const sessionName = `vibeterm-e2e-devices-window-${Date.now()}`;
  createSinglePaneSession(sessionName);
  let deviceId: string | undefined;

  try {
    deviceId = await createLocalDevice(request, sessionName, sessionName);
    await page.goto('/devices');

    // 「新建分组」先切到整理模式；「完成」回到概览
    await page.getByTestId('devices-new-folder').click();
    await expect(page.getByTestId('device-folder-new')).toBeVisible();
    await expect(page.getByTestId(`device-card-slot-${deviceId}`)).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('devices-organize-toggle').click();
    await expect(page.getByTestId('device-folder-tree')).toHaveCount(0);

    const card = await revealDevice(page, deviceId);
    const connect = card.getByTestId(`device-card-connect-${deviceId}`);
    if ((await connect.isVisible()) && (await connect.getAttribute('data-action')) === 'connect') {
      await connect.click();
    }
    const windowLink = card
      .locator(
        `[data-testid^="device-window-chip-${deviceId}-"], [data-testid^="device-window-${deviceId}-"]`
      )
      .first();
    await expect(windowLink).toBeVisible({ timeout: 20_000 });
    await windowLink.click();
    await expect(page).toHaveURL(new RegExp(`/devices/${deviceId}/windows/`));
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 20_000 });
  } finally {
    if (deviceId) await request.delete(`/api/devices/${deviceId}`).catch(() => undefined);
    ensureCleanSession(sessionName);
  }
});
