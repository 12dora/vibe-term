import { type Locator, type Page, expect } from '@playwright/test';

/**
 * 设备页上某台设备的设备块。概览卡片只直接展示节点的主设备，其余设备在标签的浮层里
 * （超过三台的在「+N」里），需要时替调用方点开。
 */
export async function revealDevice(page: Page, deviceId: string): Promise<Locator> {
  const card = page.locator(`[data-testid="device-card"][data-device-id="${deviceId}"]`);
  const chip = page.getByTestId(`device-chip-${deviceId}`);
  const overflow = page.locator('[data-testid^="devices-more-chips-"]');
  await expect(async () => {
    if (await card.isVisible()) return;
    if (await chip.isVisible()) {
      await chip.click();
      await expect(card).toBeVisible({ timeout: 2_000 });
      return;
    }
    for (const more of await overflow.all()) {
      await more.click();
      if (await card.isVisible()) return;
      await page.keyboard.press('Escape');
    }
    await expect(card).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 30_000 });
  return card;
}
