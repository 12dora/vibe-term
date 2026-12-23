import { expect, test } from '@playwright/test';
import { createLocalDevice } from './helpers/device';
import { revealDevice } from './helpers/devices-page';

// 目录配置的唯一入口是「管理设备」→ 设备 ⋯ →「目录」（设置页已无「设备与文件」标签）。
test('device files modal roots query does not reuse the sidebar file tree cache shape', async ({
  page,
  request,
}) => {
  const deviceId = await createLocalDevice(request, `e2e-files-${Date.now()}`);

  await page.route('**/api/files/roots', async (route) => {
    await route.fulfill({ status: 200, json: { roots: [] } });
  });

  await page.goto('/devices');
  await expect(page.getByTestId('devices-page')).toBeVisible();

  const card = await revealDevice(page, deviceId);
  await card.locator(`[data-testid="device-card-actions-${deviceId}"]`).click();
  await page.getByTestId(`device-card-files-${deviceId}`).click();

  await expect(page.getByTestId(`device-files-modal-${deviceId}`)).toBeVisible();
  await expect(page.getByTestId('settings-files-section')).toBeVisible();
  await expect(page.getByTestId('settings-files-empty')).toBeVisible();
});

test('default home stays fixed when adding / as a separate directory', async ({
  page,
  request,
}) => {
  const roots = async () =>
    (await (await request.get('/api/files/roots')).json()).roots as {
      id: string;
      deviceId: string;
      path: string;
      virtual?: boolean;
    }[];
  const home = (await roots()).find((root) => root.virtual);
  if (!home) throw new Error('Missing default home in the test gateway');
  await page.goto('/devices');
  const homeCard = await revealDevice(page, home.deviceId);
  await homeCard.getByTestId(`device-card-actions-${home.deviceId}`).click();
  await page.getByTestId(`device-card-files-${home.deviceId}`).click();
  await expect(page.getByTestId(`settings-files-root-enabled-${home.id}`)).toBeDisabled();
  await expect(page.getByTestId(`settings-files-root-edit-${home.id}`)).toHaveCount(0);
  await page.getByTestId('settings-files-root-add').click();
  await page.getByTestId('settings-files-path-input').fill('/');
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/files/roots')
  );
  await page.getByTestId('settings-files-form-submit').click();
  const result = await created;
  expect(result.ok()).toBeTruthy();
  const added = (await roots()).find(
    (root) => root.deviceId === home.deviceId && root.path === '/' && !root.virtual
  );
  if (!added) throw new Error('Expected a new editable directory');
  try {
    await expect(page.getByTestId(`settings-files-root-edit-${added.id}`)).toBeVisible();
    expect((await roots()).find((root) => root.id === home.id)).toMatchObject({
      deviceId: home.deviceId,
      path: home.path,
      virtual: true,
    });
  } finally {
    await request.delete(`/api/files/roots/${added.id}`);
  }
});
