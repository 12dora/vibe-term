import {
  type Browser,
  type BrowserContext,
  type Page,
  expect,
  request,
  test,
} from '@playwright/test';
import { decodeBase32, totpCode, verifyTotpCode } from '../../../packages/shared/src/auth/index.ts';
import {
  type MeshState,
  type VirtualAuthenticator,
  addVirtualAuthenticator,
  loginWithPassword,
  logout,
  meshUrl,
  openDevicesPage,
  readMeshState,
  signInToNodeFromDevicesPage,
} from './helpers/mesh-e2e';

// 文案断言按浏览器语言二选一：e2e 的 Chromium 是 en-US，本地跑成中文时也不该挂。
const INVALID_CREDENTIALS_COPY = /Incorrect username or password\.|用户名或密码错误。/;
const PASSKEY_ABORTED_COPY = /Passkey sign-in was cancelled\.|通行密钥授权已取消。/;
const PASSKEY_CHECK_COPY = /Complete the passkey check|请完成通行密钥验证/;
const TOTP_INVALID_COPY = /That code is incorrect\.|验证码不正确。/;
const PASSKEY_NOT_HERE_COPY = /No passkey is registered for this address|此地址未注册通行密钥/;

/**
 * 强路径用例声明的「公网来源」。
 *
 * entry 把来源判成 trusted-local（socket 是 loopback / 私网 / CGNAT，且不带任何转发头）的登录
 * 豁免通行密钥二次验证，而 Playwright 的浏览器正是从 loopback 连过来的。mesh 实例因此以
 * `VIBETERM_TRUST_PROXY=true` 启动（见 helpers/relay-boot.ts），用例给自己的 context 挂上
 * `x-forwarded-for`：带转发头的请求不再算本机，来源取头里的公网地址，强制走严格路径。
 * TEST-NET-3（RFC 5737）地址，永远不会撞上真实网段。
 */
const FORWARDED_PUBLIC_IP = '203.0.113.9';

let state: MeshState;
let context: BrowserContext;
let page: Page;
let authenticator: VirtualAuthenticator;

/** 带公网来源头的 context：里面每一个请求（含页面内 fetch 与 WS 握手）都会带上 XFF。 */
async function newForwardedContext(browser: Browser): Promise<BrowserContext> {
  const created = await browser.newContext();
  await created.setExtraHTTPHeaders({ 'x-forwarded-for': FORWARDED_PUBLIC_IP });
  return created;
}

/**
 * 整份文件共用一个 browser context 与一个虚拟认证器。
 *
 * 认证器里的私钥只活在这一个 context 里，而服务端一旦有了通行密钥就要求**所有**密码登录再过
 * 一次断言（`/api/auth/mode` 的 `passkeySecondFactor`）。每个用例各起一个 context，就等于第一条
 * 用例注册完之后，后面所有用例都拿不出那把凭证，密码登录全部卡在二次验证上。
 * 用例之间靠 `logout()` 回到未登录态，账号状态（那把已注册的通行密钥）刻意跨用例复用。
 */
test.beforeAll(async ({ browser }) => {
  state = readMeshState();
  context = await newForwardedContext(browser);
  page = await context.newPage();
  authenticator = await addVirtualAuthenticator(page);
});

test.afterAll(async ({ browser }) => {
  await context?.close();
  await removeRegisteredPasskeys(browser);
});

// WebAuthn 只接受域名或 localhost origin，mesh e2e 的 entry（node A）因此固定为
// http://localhost:<entryPort>（见 helpers/relay-boot.ts）。
test('mesh: register a passkey on the entry node and log in with it', async () => {
  await loginWithPassword(page, state);

  // 账号安全已从整页改成右侧滑出面板：URL 协议是任意路由 + `?panel=security`。
  await page.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('security-passkey-add')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('security-passkey-name').fill('mesh-e2e');
  await page.getByTestId('security-passkey-add').click();

  // 注册 add-passkey key-log 记录需要 root key，前端弹密码确认框重新派生。
  await expect(page.getByTestId('credential-prompt')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('credential-prompt-password').fill(state.password);
  await page.getByTestId('credential-prompt-submit').click();
  await expect(page.getByTestId('security-passkey-list')).toBeVisible({ timeout: 30_000 });

  await logout(page);

  await page.goto(meshUrl(state, '/login'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('login-page')).toBeVisible({ timeout: 30_000 });
  const passkeyButton = page.getByTestId('login-passkey');
  await expect(passkeyButton).toBeVisible({ timeout: 30_000 });
  await passkeyButton.click();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });
});

// 注册过通行密钥之后，密码本身不再是完整凭证：服务端对 `method='root'` 的登录强制要求
// 断言，前端在密码提交后自动补一次仪式。复用上一条用例注册的那把凭证，不再重复注册。
test('mesh: after a passkey is registered, password login requires the passkey', async () => {
  await logout(page);
  await gotoLogin(page);

  expect(await authModeFlag(page, 'passkeySecondFactor')).toBe(true);

  const before = await totalSignCount();
  expect(before.credentials).toBeGreaterThan(0);

  await fillCredentials(page, state.password);
  await watchSubmitLabels(page);
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });

  // 认证器真的被问过：签名计数只会因为一次成功断言而增加。
  const after = await totalSignCount();
  expect(after.signCount).toBeGreaterThan(before.signCount);
  // 中间那一帧太短，轮询抓不住，用 MutationObserver 录下按钮上出现过的全部文案。
  expect((await readSubmitLabels(page)).join('\n')).toMatch(PASSKEY_CHECK_COPY);
  // 会话真的建起来了：`/api/mesh/nodes` 需要该 node 的会话 cookie。
  expect(await meshNodesStatus(page)).toBe(200);
});

/**
 * 来源被 entry 判成 trusted-local 时，通行密钥二次验证只在 entry 自己豁免，不会带到远端 node。
 *
 * 这条用例刻意不带 `x-forwarded-for`，登录 entry 时也不挂虚拟认证器：浏览器直接从 loopback 连
 * entry，密码登录必须一次过，且全程不能触发任何 WebAuthn 仪式（`navigator.credentials.get`
 * 的调用次数是硬证据）。
 *
 * 「本机」只由这一跳的 socket 决定，不随转发请求跨节点传递：entry → forwarder → peer link →
 * 远端 `/api/auth/login` 这条链上，远端看到的是一条来自 peer 的请求，不认任何来源章
 * （入口既不再盖 `x-vibeterm-client-source`，目标也会丢弃带来的同名头）。所以通行密钥复制到远端之后，
 * 远端的 `/api/auth/mode` 报 `passkeySecondFactor: true`，按需登录远端必须过通行密钥，
 * 而这个 context 手上一把凭证都没有，登录必然失败。
 */
test('mesh: a loopback source waives the passkey on the entry only, not on a remote node', async ({
  browser,
}) => {
  // entry 登录、一次复制轮询、一次被拒的远端登录，90s 的默认档不够宽裕。
  test.setTimeout(180_000);
  const local = await browser.newContext();
  await local.addInitScript(() => {
    const store = window as unknown as { __vibetermPasskeyGetCalls?: number };
    store.__vibetermPasskeyGetCalls = 0;
    const credentials = navigator.credentials;
    if (!credentials) return;
    const original = credentials.get.bind(credentials);
    credentials.get = (options?: CredentialRequestOptions) => {
      store.__vibetermPasskeyGetCalls = (store.__vibetermPasskeyGetCalls ?? 0) + 1;
      return original(options);
    };
  });
  const localPage = await local.newPage();

  try {
    await gotoLogin(localPage);
    expect(await authModeFlag(localPage, 'passkeySecondFactor')).toBe(false);
    expect(await authModeFlag(localPage, 'passkeySecondFactorWaived')).toBe(true);

    await fillCredentials(localPage, state.password);
    await watchSubmitLabels(localPage);
    await localPage.getByTestId('login-submit').click();
    await expect(localPage.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });

    // 仪式一次都没起过：按钮上没出现过「请完成通行密钥验证」，认证器接口也没被调用。
    expect((await readSubmitLabels(localPage)).join('\n')).not.toMatch(PASSKEY_CHECK_COPY);
    expect(await passkeyGetCalls(localPage)).toBe(0);
    expect(await meshNodesStatus(localPage)).toBe(200);

    // 远端 node 的二次验证只有在通行密钥复制过去之后才会真的生效，否则下面的断言是空转的
    // （目标名下没有凭证，`checkPasskeySecondFactor` 直接放行）。
    await waitForRemotePasskeyReplication();

    // 同一个 loopback 来源看远端：二次验证生效且没有被豁免。
    expect(await remoteAuthModeFlag(localPage, state.remoteNodeId, 'passkeySecondFactor')).toBe(
      true
    );
    expect(
      await remoteAuthModeFlag(localPage, state.remoteNodeId, 'passkeySecondFactorWaived')
    ).not.toBe(true);

    // 按需登录远端：服务端回 `PASSKEY_REQUIRED`，前端补一次通行密钥仪式。这个 context 里的认证器
    // 是空的，仪式必然失败，所以远端始终登不上。entry 那一步已经断言过计数为 0，现在才挂认证器。
    await addVirtualAuthenticator(localPage);
    await openDevicesPage(localPage);
    const manualLogin = localPage.getByTestId(`devices-node-login-${state.remoteNodeId}`);
    await expect(manualLogin).toBeVisible({ timeout: 60_000 });
    await manualLogin.getByTestId(`node-login-${state.remoteNodeId}`).click();
    await expect
      .poll(
        async () =>
          (await passkeyGetCalls(localPage)) > 0 || new URL(localPage.url()).pathname === '/login',
        { timeout: 60_000, message: '远端没有索要通行密钥' }
      )
      .toBe(true);
    expect(await nodeLoggedIn(localPage, state.remoteNodeId)).toBe(false);
    expect(await nodeApiStatus(localPage, state.remoteNodeId, '/api/devices')).not.toBe(200);
  } finally {
    await local.close();
  }
});

// 反证：同一台实例、同一个账号，来源一旦是公网就仍然要求二次验证——豁免只认来源，
// 不是把这条策略整体关掉了。
test('mesh: a forwarded public source still enforces the passkey second factor', async ({
  browser,
}) => {
  const forwarded = await newForwardedContext(browser);
  const forwardedPage = await forwarded.newPage();
  try {
    await gotoLogin(forwardedPage);
    expect(await authModeFlag(forwardedPage, 'passkeySecondFactor')).toBe(true);
    expect(await authModeFlag(forwardedPage, 'passkeySecondFactorWaived')).not.toBe(true);
  } finally {
    await forwarded.close();
  }
});

/**
 * 换一个入口地址（同一实例、不同 origin）：那把通行密钥绑在 `localhost:<entryPort>` 上，
 * 在 `127.0.0.1:<entryPort>` 既弹不出来也做不完断言。
 *
 * `Origin` 头不可验证，所以「这里没有凭证」不能直接换来放行：这个地址既不在服务端配置的入口
 * 里（`VIBETERM_BASE_URL` 是 `localhost:<entryPort>`），账号也没开两步验证，因此必须被拦下，
 * 并且给出「此地址未注册通行密钥」那句而不是一句泛泛的登录失败。
 * 服务端认得的入口（站点 URL / 隧道域名 / 中继）能只凭密码登录，那条由网关单测覆盖
 * （`apps/gateway/src/mesh/auth-passkey-origin.test.ts`）。
 *
 * 同样带 `x-forwarded-for` 声明公网来源：否则本机豁免会先一步放行，证不了这条。
 */
test('mesh: an unrecognized origin cannot trade a missing passkey for a password login', async ({
  browser,
}) => {
  const other = await newForwardedContext(browser);
  await other.addInitScript(() => {
    const store = window as unknown as { __vibetermPasskeyGetCalls?: number };
    store.__vibetermPasskeyGetCalls = 0;
    const credentials = navigator.credentials;
    if (!credentials) return;
    const original = credentials.get.bind(credentials);
    credentials.get = (options?: CredentialRequestOptions) => {
      store.__vibetermPasskeyGetCalls = (store.__vibetermPasskeyGetCalls ?? 0) + 1;
      return original(options);
    };
  });
  const otherPage = await other.newPage();
  try {
    await otherPage.goto(`http://127.0.0.1:${state.entryPort}/login`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(otherPage.getByTestId('login-page')).toBeVisible({ timeout: 30_000 });
    expect(await authModeFlag(otherPage, 'passkeysForThisOrigin')).toBe(false);
    expect(await authModeFlag(otherPage, 'passkeysRegisteredElsewhere')).toBe(true);
    await expect(otherPage.getByTestId('login-passkey-other-origin')).toBeVisible();

    await fillCredentials(otherPage, state.password);
    await otherPage.getByTestId('login-submit').click();

    await expect(otherPage.getByTestId('login-error')).toHaveText(PASSKEY_NOT_HERE_COPY, {
      timeout: 60_000,
    });
    await expect(otherPage.getByTestId('sidebar')).toHaveCount(0);
    expect(new URL(otherPage.url()).pathname).toBe('/login');
    // 本地址一把凭证都没有，前端不该把用户丢进注定失败的系统弹窗。
    expect(await passkeyGetCalls(otherPage)).toBe(0);
    expect(await meshNodesStatus(otherPage)).not.toBe(200);
  } finally {
    await other.close();
  }
});

// 密码错误只给一句中性文案：账号是否存在、错在密码还是签名，一律不外泄。
test('mesh: a wrong password shows the neutral message and stays on the login page', async () => {
  await logout(page);
  await gotoLogin(page);

  await fillCredentials(page, `${state.password}-wrong`);
  await page.getByTestId('login-submit').click();

  await expect(page.getByTestId('login-error')).toHaveText(INVALID_CREDENTIALS_COPY, {
    timeout: 60_000,
  });
  await expect(page.getByTestId('login-page')).toBeVisible();
  await expect(page.getByTestId('sidebar')).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe('/login');
  expect(await meshNodesStatus(page)).not.toBe(200);
});

// 二次验证被取消（这里用「认证器无法完成用户验证」模拟：服务端下发的 options 是
// userVerification:'required'，浏览器直接抛 NotAllowedError）：停在登录页，不产生任何会话。
test('mesh: a cancelled passkey check keeps the user on the login page', async () => {
  await logout(page);
  await gotoLogin(page);

  await authenticator.setUserVerified(false);
  try {
    await fillCredentials(page, state.password);
    await page.getByTestId('login-submit').click();

    await expect(page.getByTestId('login-error')).toHaveText(PASSKEY_ABORTED_COPY, {
      timeout: 60_000,
    });
    await expect(page.getByTestId('login-page')).toBeVisible();
    await expect(page.getByTestId('sidebar')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/login');
    expect(await meshNodesStatus(page)).not.toBe(200);
  } finally {
    // 后面的用例还要用同一把凭证登录，认证器必须复原。
    await authenticator.setUserVerified(true);
  }
});

// 常规改密（不勾「同时移除…」）走 rotate-root-keep：passkey 与 TOTP 保留，服务端撤销全部会话，
// 页面用新密码静默重登所以不该掉线，登出后原来那把 passkey 仍然能登录。
test('mesh: a routine password change keeps the passkey and silently re-signs in', async () => {
  await logout(page);
  await loginWithPassword(page, state);

  // 复用第一条用例注册的那把凭证：这里要断言的是「改密不会动它」，不需要再注册一把。
  await page.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('security-passkey-list')).toBeVisible({ timeout: 30_000 });

  const nextPassword = `${state.password}-rotated`;
  // 点下按钮起就当密码已经变了：断言超时不等于服务端没应用，清理必须按最坏情况来。
  let rotated = false;
  try {
    // 复选框保持默认（未勾选）：这一条断言的就是「常规改密」这条路径。
    await expect(page.getByTestId('security-full-reset')).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('password-warning')).toHaveCount(0);
    rotated = true;
    await changePassword(state.password, nextPassword);

    // 改密撤销了全部会话，页面用内存里的新密码静默重登：无需手动登录，侧边栏与通行密钥列表都还在。
    await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 30_000 });
    await page.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('security-passkey-list')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 30_000 });

    await logout(page);

    await page.goto(meshUrl(state, '/login'), { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('login-page')).toBeVisible({ timeout: 30_000 });
    const passkeyButton = page.getByTestId('login-passkey');
    await expect(passkeyButton).toBeVisible({ timeout: 30_000 });
    await passkeyButton.click();
    await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });
  } finally {
    // 后续用例（以及重跑）都按 state.password 登录：中途哪一步失败都得把密码改回去，
    // 否则整个 mesh e2e 从这里开始全军覆没。
    if (rotated) await restorePassword(nextPassword, state.password);
  }
});

/**
 * 两步验证：登录页只要用户名和密码，验证码在点「登录」之后由对话框另问。
 *
 * 全程走 loopback 来源（入口豁免通行密钥），这样每一步都只剩验证码这一个因子；结尾关掉两步验证，
 * 后面的用例照常只凭密码登录。
 */
test('mesh: the authenticator code is asked in a dialog after the password', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const local = await browser.newContext();
  const localPage = await local.newPage();
  let secret: Uint8Array | null = null;
  try {
    await loginWithPassword(localPage, state);
    secret = await enableTotp(localPage);
    await logout(localPage);
    await gotoLogin(localPage);
    const dialog = localPage.getByTestId('login-totp-dialog');
    await expect(localPage.getByTestId('login-totp')).toHaveCount(0);

    await fillCredentials(localPage, state.password);
    await localPage.getByTestId('login-submit').click();
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(localPage.getByTestId('login-totp-0')).toBeFocused();

    // 取消：回到登录页，用户名与密码都还在。
    await localPage.getByTestId('login-totp-cancel').click();
    await expect(dialog).toHaveCount(0);
    await expect(localPage.getByTestId('login-submit')).toBeFocused();
    await expect(localPage.getByTestId('login-username')).toHaveValue(state.username);
    await expect(localPage.getByTestId('login-password')).toHaveValue(state.password);
    expect(await meshNodesStatus(localPage)).not.toBe(200);

    // 密码不对：交了验证码才知道，对话框关掉，错误显示在页面上，焦点回到「登录」按钮。
    await fillCredentials(localPage, `${state.password}-wrong`);
    await localPage.getByTestId('login-submit').click();
    await expect(localPage.getByTestId('login-totp-0')).toBeFocused({ timeout: 30_000 });
    await localPage.keyboard.type(currentCode(secret));
    await expect(localPage.getByTestId('login-error')).toHaveText(INVALID_CREDENTIALS_COPY, {
      timeout: 30_000,
    });
    await expect(dialog).toHaveCount(0);
    await expect(localPage.getByTestId('login-submit')).toBeFocused();
    await fillCredentials(localPage, state.password);

    // 没输满就回车：留在框内提示，不发请求。
    await localPage.getByTestId('login-submit').click();
    await expect(localPage.getByTestId('login-totp-0')).toBeFocused({ timeout: 30_000 });
    await localPage.keyboard.type('12');
    await localPage.keyboard.press('Enter');
    await expect(localPage.getByTestId('login-totp-error')).toBeVisible();

    // 补满成一个不对的码：对话框不关，清空并重新聚焦。
    await localPage.keyboard.type(wrongCode(secret, '12').slice(2));
    await expect(localPage.getByTestId('login-totp-error')).toHaveText(TOTP_INVALID_COPY, {
      timeout: 30_000,
    });
    await expect(localPage.getByTestId('login-totp-0')).toBeFocused();
    await expect(localPage.getByTestId('login-totp-0')).toHaveValue('');
    expect(await meshNodesStatus(localPage)).not.toBe(200);

    // 直接接着敲正确的码：第六位落下就登录，不必点按钮，也不必重输密码。
    await localPage.keyboard.type(currentCode(secret));
    await expect(localPage.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });
    expect(await meshNodesStatus(localPage)).toBe(200);
  } finally {
    if (secret) await disableTotp(localPage, secret);
    await local.close();
  }
});

function currentCode(secret: Uint8Array): string {
  return totpCode(secret, Math.floor(Date.now() / 1000));
}

/** 以 `prefix` 开头、此刻必定不会被接受的六位数。 */
function wrongCode(secret: Uint8Array, prefix: string): string {
  const now = Math.floor(Date.now() / 1000);
  for (const tail of ['3456', '9876', '5555', '0000']) {
    if (!verifyTotpCode(secret, prefix + tail, now)) return prefix + tail;
  }
  throw new Error('no rejected code found');
}

/** 在账号安全面板里启用两步验证，返回共享密钥。 */
async function enableTotp(target: Page): Promise<Uint8Array> {
  await target.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
  await target.getByTestId('security-totp-set').click();
  const uri = await target.getByTestId('security-totp-uri').locator('code').innerText();
  const secret = decodeBase32(new URL(uri).searchParams.get('secret') ?? '');
  await target.getByTestId('security-totp-password').fill(state.password);
  await target.getByTestId('security-totp-code-0').click();
  await target.keyboard.type(currentCode(secret));
  await target.getByTestId('security-totp-confirm').click();
  await expect(target.getByTestId('security-totp-clear')).toBeVisible({ timeout: 60_000 });
  return secret;
}

/** 关掉两步验证；登录没成的话先凭密码 + 验证码登进去。 */
async function disableTotp(target: Page, secret: Uint8Array): Promise<void> {
  if ((await meshNodesStatus(target)) !== 200) {
    await gotoLogin(target);
    await fillCredentials(target, state.password);
    await target.getByTestId('login-submit').click();
    await target.getByTestId('login-totp-0').click({ timeout: 30_000 });
    // 刚才可能已经用掉这个码，同一个码不能用两次：等下一个 30 秒窗口。
    const used = currentCode(secret);
    await expect.poll(() => currentCode(secret), { timeout: 40_000 }).not.toBe(used);
    await target.keyboard.type(currentCode(secret));
    await expect(target.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });
  }
  await target.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
  await target.getByTestId('security-totp-clear').click();
  await target.getByTestId('credential-prompt-password').fill(state.password);
  await target.getByTestId('credential-prompt-submit').click();
  await expect(target.getByTestId('security-totp-clear')).toHaveCount(0, { timeout: 60_000 });
}

/**
 * 删掉本文件注册的通行密钥：它会复制到远端 node，而远端对所有来源都要二次验证，留着的话
 * 排在后面的用例文件一个都登不上远端。走 loopback 来源（入口豁免），不依赖那把认证器还在。
 */
async function removeRegisteredPasskeys(browser: Browser): Promise<void> {
  const local = await browser.newContext();
  try {
    const localPage = await local.newPage();
    await loginWithPassword(localPage, state);
    if (await remoteAuthModeFlag(localPage, state.remoteNodeId, 'passkeySecondFactor')) {
      await localPage.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
      const remove = localPage.locator('[data-testid^="security-passkey-remove-"]');
      await expect(remove).toHaveCount(1, { timeout: 30_000 });
      await remove.click();
      await localPage.getByTestId('credential-prompt-password').fill(state.password);
      await localPage.getByTestId('credential-prompt-submit').click();
      await expect(remove).toHaveCount(0, { timeout: 30_000 });
    }
    await expect
      .poll(() => remoteAuthModeFlag(localPage, state.remoteNodeId, 'passkeySecondFactor'), {
        timeout: 20_000,
      })
      .toBe(false);
  } finally {
    await local.close();
  }
}

async function gotoLogin(target: Page): Promise<void> {
  await target.goto(meshUrl(state, '/login'), { waitUntil: 'domcontentloaded' });
  await expect(target.getByTestId('login-page')).toBeVisible({ timeout: 30_000 });
}

async function fillCredentials(target: Page, password: string): Promise<void> {
  await target.getByTestId('login-username').fill(state.username);
  await target.getByTestId('login-password').fill(password);
}

/** `/api/auth/mode` 的某个布尔字段；从页面里发请求，Origin 与来源头都与登录时完全一致。 */
async function authModeFlag(target: Page, field: string): Promise<boolean | undefined> {
  return target.evaluate(
    (key) =>
      fetch('/api/auth/mode', { credentials: 'include' })
        .then((res) => res.json())
        .then((body: Record<string, unknown>) => body[key] as boolean | undefined),
    field
  );
}

/**
 * 等通行密钥复制到远端 node（key log 复制有延迟，超时 20s）。
 *
 * 探测是一条带**公网来源**头的独立请求：远端 `/api/auth/mode` 的 `passkeySecondFactor` 是
 * `hasPasskeys && !waived`，公网来源恒不豁免，字段为 true 就只意味着「复制完成」。
 * 调用方随后再从 loopback 来源读同一个字段，证明那边同样没有被豁免。
 *
 * `/n/<id>/api/auth/mode` 属于登录前公开面（`AUTH_LOGIN_PUBLIC_PATHS`），转发也不要求
 * 入口会话，所以不用登录任何节点，也不必为它另开一个浏览器 context。
 */
async function waitForRemotePasskeyReplication(): Promise<void> {
  const probe = await request.newContext({
    extraHTTPHeaders: { 'x-forwarded-for': FORWARDED_PUBLIC_IP },
  });
  try {
    const url = meshUrl(state, `/n/${state.remoteNodeId}/api/auth/mode`);
    const secondFactorOn = async () => {
      try {
        const res = await probe.get(url);
        return res.ok() ? (await res.json()).passkeySecondFactor : undefined;
      } catch {
        return undefined;
      }
    };
    await expect
      .poll(secondFactorOn, {
        timeout: 20_000,
        message: `通行密钥未复制到 ${state.remoteNodeName}，远端的二次验证还没生效`,
      })
      .toBe(true);
  } finally {
    await probe.dispose();
  }
}

/** 远端 node 的 `/api/auth/mode` 某个布尔字段；请求经入口转发走 peer link。 */
async function remoteAuthModeFlag(
  target: Page,
  nodeId: string,
  field: string
): Promise<boolean | undefined> {
  return target.evaluate(
    ([id, key]) =>
      fetch(`/n/${id}/api/auth/mode`, { credentials: 'include' })
        .then((res) => (res.ok ? res.json() : {}))
        .then((body: Record<string, unknown>) => body[key] as boolean | undefined)
        .catch(() => undefined),
    [nodeId, field] as const
  );
}

/** 经入口转发打远端某个接口的状态码：200 需要该 node 自己的会话 cookie。 */
async function nodeApiStatus(target: Page, nodeId: string, path: string): Promise<number> {
  return target.evaluate(
    ([id, rest]) =>
      fetch(`/n/${id}${rest}`, { credentials: 'include' })
        .then((res) => res.status)
        .catch(() => 0),
    [nodeId, path] as const
  );
}

/** 浏览器此刻有没有该 node 的会话 cookie（`/api/mesh/nodes` 的 `loggedIn` 就是这个）。 */
async function nodeLoggedIn(target: Page, nodeId: string): Promise<boolean> {
  return target.evaluate(
    (id) =>
      fetch('/api/mesh/nodes', { credentials: 'include' })
        .then((res) => res.json())
        .then(
          (body: { nodes?: { id: string; loggedIn?: boolean }[] }) =>
            body.nodes?.some((node) => node.id === id && node.loggedIn === true) === true
        )
        .catch(() => false),
    nodeId
  );
}

/** 需要会话的接口的状态码：200 表示这个浏览器手上真的有 entry 的会话 cookie。 */
async function meshNodesStatus(target: Page): Promise<number> {
  return target.evaluate(() =>
    fetch('/api/mesh/nodes', { credentials: 'include' })
      .then((res) => res.status)
      .catch(() => 0)
  );
}

/** 本 document 至今起过几次 WebAuthn 断言仪式（由 context 的 init script 计数）。 */
async function passkeyGetCalls(target: Page): Promise<number> {
  return target.evaluate(
    () =>
      (window as unknown as { __vibetermPasskeyGetCalls?: number }).__vibetermPasskeyGetCalls ?? 0
  );
}

async function totalSignCount(): Promise<{ credentials: number; signCount: number }> {
  const rows = await authenticator.credentials();
  return {
    credentials: rows.length,
    signCount: rows.reduce((sum, row) => sum + row.signCount, 0),
  };
}

/** 录下登录按钮上出现过的所有文案：`passkeyCheck` 那一帧只存在于仪式的那几毫秒里。 */
async function watchSubmitLabels(target: Page): Promise<void> {
  await target.evaluate(() => {
    const store = window as unknown as { __vibetermSubmitLabels?: string[] };
    store.__vibetermSubmitLabels = [];
    const button = document.querySelector('[data-testid="login-submit"]');
    if (!button) return;
    store.__vibetermSubmitLabels.push(button.textContent ?? '');
    new MutationObserver(() => {
      store.__vibetermSubmitLabels?.push(button.textContent ?? '');
    }).observe(button, { childList: true, characterData: true, subtree: true });
  });
}

async function readSubmitLabels(target: Page): Promise<string[]> {
  return target.evaluate(
    () => (window as unknown as { __vibetermSubmitLabels?: string[] }).__vibetermSubmitLabels ?? []
  );
}

/** 在已打开的账号安全面板里改一次密码，等成功提示。 */
async function changePassword(from: string, to: string): Promise<void> {
  await expect(page.getByTestId('security-old-password')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('security-old-password').fill(from);
  await page.getByTestId('security-new-password').fill(to);
  await page.getByTestId('security-confirm-password').fill(to);
  await page.getByTestId('security-change-password').click();
  // 先等「出结果」，再断言这个结果是成功：直接等 security-ok 的话，改密走成 notice / error
  // 时只会得到一句「元素没出现」，看不出服务端到底做了什么。
  const ok = page.getByTestId('security-ok');
  const outcome = ok.or(page.getByTestId('security-notice')).or(page.getByTestId('security-error'));
  await expect(outcome.first()).toBeVisible({ timeout: 60_000 });
  await expect(ok, `改密结果：${await outcome.first().innerText()}`).toBeVisible();
}

/**
 * 兜底把密码改回去：会话可能已经没了（用例在登出之后失败），所以先用当前密码登一次。
 * 这一步失败只打日志——真正的失败原因是 try 里那条断言，不能被清理异常盖掉。
 */
async function restorePassword(from: string, to: string): Promise<void> {
  try {
    await page.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
    if (
      !(await page
        .getByTestId('security-old-password')
        .isVisible()
        .catch(() => false))
    ) {
      await loginWithPassword(page, { ...state, password: from });
      await page.goto(meshUrl(state, '/?panel=security'), { waitUntil: 'domcontentloaded' });
    }
    await changePassword(from, to);
  } catch (err) {
    console.error(`mesh-passkey: 未能把密码改回 ${to}，后续用例需要重置 mesh 环境`, err);
  }
}
