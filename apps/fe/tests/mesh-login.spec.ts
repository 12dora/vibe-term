import { type Page, expect, test } from '@playwright/test';
import { DEFAULT_TERMINAL_SHORTCUTS, type TerminalShortcutSettings } from '@vibeterm/shared';
import {
  type MeshState,
  createDeviceOnNode,
  createRemoteTmuxSession,
  deleteDeviceOnNode,
  killRemoteTmuxSession,
  loginWithPassword,
  meshTmux,
  meshUrl,
  openDevicesPage,
  readMeshState,
  readTerminalBuffer,
  signInToNodeFromDevicesPage,
} from './helpers/mesh-e2e';
import { signedRequest } from './helpers/signed-request';

let state: MeshState;

test.beforeAll(() => {
  state = readMeshState();
});

/** 浏览器此刻有没有该 node 的会话 cookie（`/api/mesh/nodes` 的 `loggedIn` 就是这个）。 */
async function nodeLoggedIn(page: Page, nodeId: string): Promise<boolean> {
  return page.evaluate(
    (id) =>
      fetch('/api/mesh/nodes', { credentials: 'include' })
        .then((res) => res.json())
        .then(
          (body: { nodes: { id: string; loggedIn: boolean }[] }) =>
            body.nodes.find((node) => node.id === id)?.loggedIn === true
        )
        .catch(() => false),
    nodeId
  );
}

test('mesh: other nodes join the sidebar only after one of their devices is enabled', async ({
  page,
}) => {
  await loginWithPassword(page, state);

  const nodeList = page.getByTestId('sidebar-node-list');
  await expect(nodeList).toBeVisible({ timeout: 30_000 });

  // entry（node A）在侧边栏用 `self` 作为 runtime node id；远端 node 的设备缺省不显示，
  // 整节（含登录入口）都不出现——登录别的节点统一走「管理设备」。
  await expect(page.getByTestId('sidebar-node-header-self')).toBeVisible();
  await expect(page.getByTestId(`sidebar-node-header-${state.remoteNodeId}`)).toHaveCount(0);

  // 侧边栏渲染的成员集就是 entry 的 /api/mesh/nodes：两台、远端在线。
  // 登录页只登录 entry 自身（`loginSelf` 不做 fan-out）；远端的 `loggedIn` 取决于设备页
  // 静默登录（会话钥在手时自动登）是否已经跑完，与时序相关，这里不断言它。
  const nodes = await page.evaluate(() =>
    fetch('/api/mesh/nodes', { credentials: 'include' })
      .then((res) => res.json())
      .then((body: { nodes: { id: string; online: boolean; loggedIn: boolean }[] }) => body.nodes)
  );
  expect(nodes.map((node) => node.id).sort()).toEqual(
    [state.entryNodeId, state.remoteNodeId].sort()
  );
  const remote = nodes.find((node) => node.id === state.remoteNodeId);
  expect(remote?.online).toBe(true);

  // 「管理设备」里登录远端 node：登录成功后它在设备页可管理，但侧边栏仍然不列出——
  // 一台设备都没打开侧边栏显示。
  await signInToNodeFromDevicesPage(page, state.remoteNodeId);
  await expect(page.getByTestId(`devices-node-header-${state.remoteNodeId}`)).toBeVisible();
  await expect(page.getByTestId(`sidebar-node-header-${state.remoteNodeId}`)).toHaveCount(0);

  const deviceName = `vibeterm-mesh-sidebar-${Date.now()}`;
  const deviceId = await createDeviceOnNode(page, state, state.remoteNodeId, {
    name: deviceName,
    session: deviceName,
  });
  try {
    await page.reload();
    await expect(page.getByTestId('devices-page-container')).toBeVisible({ timeout: 30_000 });
    const card = page.locator(`[data-testid="device-card"][data-device-id="${deviceId}"]`);
    await expect(card).toBeVisible({ timeout: 30_000 });

    const toggle = page.getByTestId(`devices-node-toggle-${state.remoteNodeId}`);
    await toggle.click();
    await expect(card).toBeHidden();
    await page.reload();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(card).toBeVisible();
    await expect(card.getByRole('link', { name: deviceName })).toHaveAttribute(
      'href',
      `/n/${state.remoteNodeId}/devices/${deviceId}`
    );
    const organize = page.getByTestId('devices-organize-toggle');
    const handle = page.getByTestId(`device-card-handle-${deviceId}`);
    await expect(handle).toBeHidden();
    await organize.click();
    await expect(handle).toBeVisible();
    await organize.click();
    await expect(handle).toBeHidden();
    await page.getByTestId(`device-card-actions-${deviceId}`).click();
    await page.getByTestId(`device-card-sidebar-${deviceId}`).click();
    await expect(page.getByTestId(`sidebar-node-header-${state.remoteNodeId}`)).toBeVisible({
      timeout: 30_000,
    });
    // 徽标 title 是 `<展示名> · <nodeId>`。刚 join 完那一段时间里 name 会退化成 nodeId，
    // 所以断言只锚定 nodeId。
    await expect(
      page.getByTestId('sidebar-node-list').getByTestId(`node-badge-${state.remoteNodeId}`).first()
    ).toHaveAttribute('title', new RegExp(`${state.remoteNodeId}$`));
  } finally {
    await deleteDeviceOnNode(page, state, state.remoteNodeId, deviceId);
  }
});

test('mesh: the remote node signs in silently, and survives a full page reload', async ({
  page,
}) => {
  await loginWithPassword(page, state);

  // SPA 内部跳到设备页：一下都不用点，远端 node 由静默门闸自己登上（会话钥还在内存里）。
  await openDevicesPage(page);
  await expect(page.getByTestId(`devices-node-panel-${state.remoteNodeId}`)).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByTestId(`devices-node-login-${state.remoteNodeId}`)).toHaveCount(0);
  await expect(page.getByTestId('login-page')).toHaveCount(0);

  // 撤掉远端 node 的会话 cookie 再整页刷新：新 document 的内存是空的，只能靠 IndexedDB 里
  // 那把不可导出的 sk_sess 恢复出会话钥再登一次——iOS PWA 每次冷启动就是这个场景。
  // 2.0 起 cookie 名是 `vibeterm_s_<nodeId>`，`tmex_s_` 只作旧名兼容读取：两个都清才算撤掉会话
  // （见 apps/gateway/src/auth/cookies.ts 的 NODE_SESSION_COOKIE_PREFIX / LEGACY_…）。
  await page.context().clearCookies({ name: `vibeterm_s_${state.remoteNodeId}` });
  await page.context().clearCookies({ name: `tmex_s_${state.remoteNodeId}` });
  expect(await nodeLoggedIn(page, state.remoteNodeId)).toBe(false);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('devices-page-container')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId(`devices-node-panel-${state.remoteNodeId}`)).toBeVisible({
    timeout: 60_000,
  });
  // 既没退回登录页，也没退回「登录此节点」按钮
  await expect(page.getByTestId('login-page')).toHaveCount(0);
  await expect(page.getByTestId(`node-login-${state.remoteNodeId}`)).toHaveCount(0);
  // 侧证：会话 cookie 是这次刷新之后重新签发的
  await expect.poll(() => nodeLoggedIn(page, state.remoteNodeId), { timeout: 30_000 }).toBe(true);
});

test('mesh: devices page renders each node as an expanded full-width section with aligned status', async ({
  page,
}) => {
  await loginWithPassword(page, state);
  await signInToNodeFromDevicesPage(page, state.remoteNodeId);

  await page.setViewportSize({ width: 1440, height: 900 });
  const list = page.getByTestId('devices-node-list').first();
  const selfGroup = page.getByTestId('devices-node-group-self');
  const remoteGroup = page.getByTestId(`devices-node-group-${state.remoteNodeId}`);
  const selfHeader = page.getByTestId('devices-node-header-self');
  const remoteHeader = page.getByTestId(`devices-node-header-${state.remoteNodeId}`);
  const selfStatus = page.getByTestId('devices-node-status-self');
  const remoteStatus = page.getByTestId(`devices-node-status-${state.remoteNodeId}`);

  await expect(list).toBeVisible();
  await expect(page.getByTestId('devices-node-grid')).toHaveCount(0);
  await expect(page.locator('[data-span]')).toHaveCount(0);
  await expect(selfGroup).toBeVisible();
  await expect(remoteGroup).toBeVisible();
  await expect(page.getByTestId('devices-node-panel-self')).toBeVisible();
  await expect(page.getByTestId(`devices-node-panel-${state.remoteNodeId}`)).toBeVisible();
  await expect(selfStatus).toBeVisible();
  await expect(remoteStatus).toBeVisible();

  const [
    listBox,
    selfBox,
    remoteBox,
    selfHeaderBox,
    remoteHeaderBox,
    selfStatusBox,
    remoteStatusBox,
  ] = await Promise.all([
    list.boundingBox(),
    selfGroup.boundingBox(),
    remoteGroup.boundingBox(),
    selfHeader.boundingBox(),
    remoteHeader.boundingBox(),
    selfStatus.boundingBox(),
    remoteStatus.boundingBox(),
  ]);
  expect(listBox).not.toBeNull();
  expect(selfBox).not.toBeNull();
  expect(remoteBox).not.toBeNull();
  expect(selfHeaderBox).not.toBeNull();
  expect(remoteHeaderBox).not.toBeNull();
  expect(selfStatusBox).not.toBeNull();
  expect(remoteStatusBox).not.toBeNull();

  if (
    listBox &&
    selfBox &&
    remoteBox &&
    selfHeaderBox &&
    remoteHeaderBox &&
    selfStatusBox &&
    remoteStatusBox
  ) {
    // 全宽纵向堆叠，不并排成磁贴
    expect(Math.abs(selfBox.width - listBox.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(remoteBox.width - listBox.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(remoteBox.x - selfBox.x)).toBeLessThanOrEqual(2);
    expect(remoteBox.y).toBeGreaterThanOrEqual(selfBox.y + selfBox.height - 1);
    // 各节点状态徽标紧贴各自节点头右缘并保持单行垂直对齐
    expect(
      Math.abs(selfHeaderBox.x + selfHeaderBox.width - (selfStatusBox.x + selfStatusBox.width))
    ).toBeLessThanOrEqual(4);
    expect(
      Math.abs(
        remoteHeaderBox.x + remoteHeaderBox.width - (remoteStatusBox.x + remoteStatusBox.width)
      )
    ).toBeLessThanOrEqual(4);
  }

  // 窄屏响应式：保持纵向堆叠且不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('devices-node-header-self')).toBeVisible();
  await expect(page.getByTestId(`devices-node-header-${state.remoteNodeId}`)).toBeVisible();
  const [narrowSelfBox, narrowRemoteBox] = await Promise.all([
    selfGroup.boundingBox(),
    remoteGroup.boundingBox(),
  ]);
  expect(narrowSelfBox).not.toBeNull();
  expect(narrowRemoteBox).not.toBeNull();
  if (narrowSelfBox && narrowRemoteBox) {
    expect(narrowRemoteBox.y).toBeGreaterThanOrEqual(narrowSelfBox.y + narrowSelfBox.height - 1);
  }
  const overflow = await page.getByTestId('devices-page-container').evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
});

test('mesh: terminal on the joined node echoes through the entry', async ({ page }) => {
  const sessionName = `vibeterm-mesh-e2e-${Date.now()}`;
  const marker = `VIBETERM_MESH_MARKER_${Date.now()}`;
  createRemoteTmuxSession(state, sessionName);
  let deviceId: string | undefined;

  try {
    await loginWithPassword(page, state);
    // `/n/:id/api/*` 要该 node 的会话；按需登录的入口在「管理设备」里。
    await signInToNodeFromDevicesPage(page, state.remoteNodeId);
    deviceId = await createDeviceOnNode(page, state, state.remoteNodeId, {
      name: sessionName,
      session: sessionName,
    });

    await page.goto(meshUrl(state, `/n/${state.remoteNodeId}/devices/${deviceId}`), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.getByTestId('device-page')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.xterm').first()).toBeVisible({ timeout: 30_000 });

    await page.locator('.xterm').first().click();
    await page.keyboard.type(`echo ${marker}`);
    await page.keyboard.press('Enter');

    await expect.poll(() => readTerminalBuffer(page), { timeout: 30_000 }).toContain(marker);

    // 侧证：marker 真的落在远端 node 的 tmux pane 上，而不是只由前端本地回显。
    expect(meshTmux(state.nodeTmuxSocket, `capture-pane -p -t ${sessionName}`)).toContain(marker);
  } finally {
    if (deviceId) await deleteDeviceOnNode(page, state, state.remoteNodeId, deviceId);
    killRemoteTmuxSession(state, sessionName);
  }
});

test('mesh: remote terminal shortcut bar and sheet use entry settings', async ({ page }) => {
  const sessionName = `vibeterm-mesh-sc-${Date.now()}`;
  const marker = 'VTSC_REMOTE_TEST';
  const entryPath = '/api/settings/terminal-shortcuts';
  const remotePath = `/n/${state.remoteNodeId}/api/settings/terminal-shortcuts`;
  const readShortcuts = async (path: string) => {
    const res = await signedRequest(page, 'GET', path);
    expect(res.ok(), `GET ${path}: ${res.status()}`).toBeTruthy();
    return (res.json() as { settings: TerminalShortcutSettings }).settings;
  };
  const pollFirst = () => expect.poll(async () => (await readShortcuts(entryPath)).items[0]);
  createRemoteTmuxSession(state, sessionName);
  let deviceId: string | undefined;
  let entryShortcutsEdited = false;

  try {
    await loginWithPassword(page, state);
    await signInToNodeFromDevicesPage(page, state.remoteNodeId);
    deviceId = await createDeviceOnNode(page, state, state.remoteNodeId, {
      name: sessionName,
      session: sessionName,
    });
    const priorEntry = await readShortcuts(entryPath);
    expect(priorEntry.items).toEqual(DEFAULT_TERMINAL_SHORTCUTS);
    expect(priorEntry.useIcons).toBe(false);
    const remoteBefore = await readShortcuts(remotePath);

    await page.goto(meshUrl(state, '/settings?tab=terminal'), { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('terminal-shortcuts-editor')).toBeVisible({ timeout: 30_000 });
    const enterLabel = page.getByTestId('shortcut-editor-label-enter');
    await enterLabel.fill('ENTRY1');
    await expect(page.getByTestId('shortcut-save')).toBeEnabled();
    await enterLabel.blur();
    const enterPayload = page.getByTestId('shortcut-editor-payload-enter');
    await enterPayload.fill(marker);
    await enterPayload.blur();
    const enterHandle = page.getByTestId('shortcut-editor-row-enter').locator('button').first();
    await enterHandle.focus();
    await page.keyboard.press('Space');
    await expect(enterHandle).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await page.keyboard.press('ArrowUp');
    await expect(page.getByTestId('shortcut-editor-row-paste')).toHaveAttribute(
      'style',
      /translate3d\([^,]+,\s*-?[1-9]\d*(?:\.\d+)?px,/
    );
    await page.keyboard.press('Space');
    const firstRow = page.getByTestId('shortcut-editor-list').locator('> div').first();
    await expect(firstRow).toHaveAttribute('data-testid', 'shortcut-editor-row-enter');
    entryShortcutsEdited = true;
    await page.getByTestId('shortcut-save').click();
    await pollFirst().toMatchObject({ id: 'enter', label: 'ENTRY1', payload: marker });

    await page.goto(meshUrl(state, `/n/${state.remoteNodeId}/devices/${deviceId}`), {
      waitUntil: 'domcontentloaded',
    });
    const firstBottom = page.getByTestId('terminal-shortcuts-row').locator('button').first();
    const expectFirstBottom = async (label: string) => {
      await expect(firstBottom).toHaveAttribute('data-testid', 'terminal-shortcut-enter', {
        timeout: 30_000,
      });
      await expect(firstBottom).toHaveText(label);
    };
    await expectFirstBottom('ENTRY1');
    await expect(firstBottom).toBeEnabled({ timeout: 30_000 });
    await firstBottom.click();
    await expect.poll(() => readTerminalBuffer(page), { timeout: 30_000 }).toContain(marker);

    await page.getByTestId('keyboard-behavior-open-button').click();
    const sheet = page.getByTestId('keyboard-behavior-sheet');
    const sheetLabel = sheet.getByTestId('shortcut-editor-label-enter');
    await expect(sheetLabel).toHaveValue('ENTRY1');
    await sheetLabel.fill('ENTRY2');
    await sheetLabel.blur();
    await sheet.getByTestId('shortcut-save').click();
    await pollFirst().toMatchObject({ id: 'enter', label: 'ENTRY2' });

    await sheet.locator('[data-slot="sheet-close"]').click();
    await expect(sheet).toBeHidden();
    await expectFirstBottom('ENTRY2');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectFirstBottom('ENTRY2');
    expect(await readShortcuts(remotePath)).toEqual(remoteBefore);
  } finally {
    try {
      if (entryShortcutsEdited) {
        await page.goto(meshUrl(state, '/settings?tab=terminal'), {
          waitUntil: 'domcontentloaded',
        });
        await expect(page.getByTestId('terminal-shortcuts-editor')).toBeVisible({
          timeout: 30_000,
        });
        await page.getByTestId('shortcut-reset').click();
        await expect(
          page.getByTestId('shortcut-editor-list').locator('> div').first()
        ).toHaveAttribute('data-testid', 'shortcut-editor-row-paste');
        const saveButton = page.getByTestId('shortcut-save');
        await expect(saveButton).toBeEnabled();
        await saveButton.click();
        await expect
          .poll(async () => {
            const restored = await readShortcuts(entryPath);
            return { items: restored.items, useIcons: restored.useIcons };
          })
          .toEqual({ items: DEFAULT_TERMINAL_SHORTCUTS, useIcons: false });
      }
    } finally {
      try {
        if (deviceId) await deleteDeviceOnNode(page, state, state.remoteNodeId, deviceId);
      } finally {
        killRemoteTmuxSession(state, sessionName);
      }
    }
  }
});
