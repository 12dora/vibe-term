import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type Page, expect } from '@playwright/test';

/** mesh Playwright 项目读到的拓扑：入口是 relay-boot 的 node A，远端是 node B。 */
export interface MeshState {
  baseUrl: string;
  entryPort: number;
  username: string;
  password: string;
  uid: string;
  entryNodeId: string;
  remoteNodeId: string;
  remoteNodeName: string;
  entryTmuxSocket: string;
  nodeTmuxSocket: string;
  /** 中继公网地址：远端节点上的分享链接走 `<relay>/n/<id>/s/<share>`。 */
  relayPublicUrl: string;
  supervisorPid: number;
  tmpDir: string;
}

interface RelayBootStateFile {
  supervisorPid: number;
  tmpDir: string;
  username: string;
  password: string;
  uid: string;
  a: { port: number; nodeId: string; tmuxSocket: string };
  b: { nodeId: string; name: string; tmuxSocket: string };
  relay: { publicUrl: string };
}

const BOOT_SCRIPT = join('apps', 'fe', 'tests', 'helpers', 'relay-boot.ts');

export function meshStatePath(): string {
  return process.env.VIBETERM_MESH_E2E_STATE || '/tmp/vibeterm-mesh-e2e-state.json';
}

// Playwright 在 CJS / ESM 两种转译下 __dirname 与 import.meta 各只有一个可用，
// 这里改为从 cwd 上溯找 boot 脚本，两种模式都成立。
function repoRoot(): string {
  let current = process.cwd();
  while (true) {
    if (existsSync(join(current, BOOT_SCRIPT))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error(`repo root not found from ${process.cwd()}`);
    current = parent;
  }
}

function bunExecutable(): string {
  const explicit = process.env.VIBETERM_E2E_BUN;
  if (explicit) return explicit;
  const home = process.env.HOME;
  if (home) {
    const candidate = join(home, '.bun', 'bin', 'bun');
    if (existsSync(candidate)) return candidate;
  }
  return 'bun';
}

function mapRelayState(raw: RelayBootStateFile): MeshState {
  if (!raw.a?.port || !raw.a.nodeId || !raw.b?.nodeId || !raw.relay?.publicUrl) {
    throw new Error('relay-boot state is missing node A/B or relay fields');
  }
  return {
    // WebAuthn 只接受 localhost origin；A 的 VIBETERM_BASE_URL 也是这个。
    baseUrl: `http://localhost:${raw.a.port}`,
    entryPort: raw.a.port,
    username: raw.username,
    password: raw.password,
    uid: raw.uid,
    entryNodeId: raw.a.nodeId,
    remoteNodeId: raw.b.nodeId,
    remoteNodeName: raw.b.name,
    entryTmuxSocket: raw.a.tmuxSocket,
    nodeTmuxSocket: raw.b.tmuxSocket,
    relayPublicUrl: raw.relay.publicUrl,
    supervisorPid: raw.supervisorPid,
    tmpDir: raw.tmpDir,
  };
}

export function readMeshState(): MeshState {
  const path = meshStatePath();
  if (!existsSync(path)) {
    throw new Error(
      `mesh state not found at ${path}; run the mesh e2e via \`bun run scripts/run-e2e.ts --project mesh\``
    );
  }
  return mapRelayState(JSON.parse(readFileSync(path, 'utf8')) as RelayBootStateFile);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** 拉起 relay + node A + node B 主管进程（detached），等 state 文件落盘。 */
export async function bootMesh(timeoutMs = 300_000): Promise<MeshState> {
  const statePath = meshStatePath();
  const logPath = `${statePath.replace(/\.json$/, '')}.log`;
  rmSync(statePath, { force: true });
  rmSync(logPath, { force: true });

  const root = repoRoot();
  const child = spawn(bunExecutable(), [resolve(root, BOOT_SCRIPT), '--state', statePath], {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(statePath)) {
      child.unref();
      child.stdout?.destroy();
      child.stderr?.destroy();
      return readMeshState();
    }
    if (exited) {
      throw new Error(`relay-boot exited before writing state:\n${output}`);
    }
    await sleep(500);
  }
  child.kill('SIGTERM');
  throw new Error(`relay-boot timed out after ${timeoutMs}ms:\n${output}`);
}

export async function stopMesh(): Promise<void> {
  const statePath = meshStatePath();
  if (!existsSync(statePath)) return;
  const state = readMeshState();
  try {
    process.kill(state.supervisorPid, 'SIGTERM');
  } catch {
    // already gone
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      process.kill(state.supervisorPid, 0);
    } catch {
      break;
    }
    await sleep(200);
  }
  try {
    process.kill(state.supervisorPid, 'SIGKILL');
  } catch {
    // already gone
  }
  rmSync(state.tmpDir, { recursive: true, force: true });
  rmSync(statePath, { force: true });
}

export function meshUrl(state: MeshState, path: string): string {
  return `${state.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
}

/** 在 mesh e2e 专用 tmux socket 上执行命令；socket 名与生产/默认 socket 完全隔离。 */
export function meshTmux(socket: string, args: string): string {
  const result = spawnSync('sh', ['-c', `tmux -L ${socket} ${args}`], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`tmux -L ${socket} ${args} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

export function createRemoteTmuxSession(state: MeshState, sessionName: string): void {
  spawnSync('sh', ['-c', `tmux -L ${state.nodeTmuxSocket} kill-session -t ${sessionName}`], {
    stdio: 'ignore',
  });
  meshTmux(
    state.nodeTmuxSocket,
    `new-session -d -s ${sessionName} "sh -lc 'echo PANE0_READY; exec sh'"`
  );
}

export function killRemoteTmuxSession(state: MeshState, sessionName: string): void {
  spawnSync('sh', ['-c', `tmux -L ${state.nodeTmuxSocket} kill-session -t ${sessionName}`], {
    stdio: 'ignore',
  });
}

/** 走真实登录页做密码登录，等待 fan-out 完成、侧边栏渲染。 */
export async function loginWithPassword(page: Page, state: MeshState): Promise<void> {
  await page.goto(meshUrl(state, '/login'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('login-page')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('login-username').fill(state.username);
  await page.getByTestId('login-password').fill(state.password);
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 90_000 });
}

export async function logout(page: Page): Promise<void> {
  await page
    .evaluate(() =>
      fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).then(() => undefined)
    )
    .catch(() => undefined);
  await page.context().clearCookies();
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await clearPersistedSessionKey(page);
}

/**
 * 删掉 IndexedDB 里持久化的会话钥（`vibeterm-auth` / `session` / `current`）。
 *
 * 会话钥现在能跨 document 活下来（不可导出的 WebCrypto 私钥 + 18 小时 delegation），所以
 * 「回到未登录状态」除了清 cookie 还得清它，否则下一次进页面会被静默登录接管。
 *
 * 删的是**那一条记录**而不是整个库：`deleteDatabase()` 遇到还没关掉的连接会挂在 `blocked`
 * 上，此后同源的每一次 `open()` 都排在它后面永不返回——应用侧的持久化队列（串行）会因此
 * 整个卡死。同一个 browser context 里连着跑多条用例时这一点是致命的。
 */
export async function clearPersistedSessionKey(page: Page): Promise<void> {
  await page
    .evaluate(
      () =>
        new Promise<void>((resolve) => {
          const open = indexedDB.open('vibeterm-auth', 1);
          open.onupgradeneeded = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains('session')) db.createObjectStore('session');
          };
          open.onerror = () => resolve();
          open.onblocked = () => resolve();
          open.onsuccess = () => {
            const db = open.result;
            const done = () => {
              db.close();
              resolve();
            };
            try {
              const tx = db.transaction('session', 'readwrite');
              tx.oncomplete = done;
              tx.onabort = done;
              tx.onerror = done;
              tx.objectStore('session').delete('current');
            } catch {
              done();
            }
          };
        })
    )
    .catch(() => undefined);
}

/** 虚拟认证器句柄：凭证只活在这一个 CDP 会话里，换 browser context 就没了。 */
export interface VirtualAuthenticator {
  authenticatorId: string;
  /** 认证器里现有的凭证；`signCount` 每做成一次断言就 +1，用来证明仪式真的走过。 */
  credentials(): Promise<{ credentialId: string; signCount: number }[]>;
  /**
   * 开关用户验证。服务端下发的 options 是 `userVerification: 'required'`，关掉之后
   * 认证器无法完成 UV，浏览器直接抛 `NotAllowedError`——等价于用户取消仪式。
   */
  setUserVerified(value: boolean): Promise<void>;
}

/** CDP 虚拟认证器：让 WebAuthn 注册/断言在无头 Chromium 里可以自动完成。 */
export async function addVirtualAuthenticator(page: Page): Promise<VirtualAuthenticator> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return {
    authenticatorId,
    credentials: async () => {
      const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
      return credentials.map((row) => ({
        credentialId: row.credentialId,
        signCount: row.signCount,
      }));
    },
    setUserVerified: async (value) => {
      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: value });
    },
  };
}

/** 读整个 xterm buffer（不止视口），marker 被滚出屏幕时也能命中。 */
export async function readTerminalBuffer(page: Page): Promise<string> {
  return page.evaluate(() => {
    const term = (window as unknown as { __vibetermE2eXterm?: XtermHandle }).__vibetermE2eXterm;
    if (!term) return '';
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buffer.length; y += 1) {
      const line = buffer.getLine(y);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines.join('\n');
  });
}

interface XtermHandle {
  buffer: {
    active: {
      length: number;
      getLine: (y: number) => { translateToString: (trim: boolean) => string } | null;
    };
  };
}

/** SPA 内部跳转到设备页（外壳与侧边栏都不重挂）。 */
export async function openDevicesPage(page: Page): Promise<void> {
  await page.locator('a[href="/devices"]').first().click();
  await expect(page.getByTestId('devices-page-container')).toBeVisible({ timeout: 30_000 });
}

/**
 * 从「管理设备」拿到某台远端 node 的会话。
 *
 * 登录页只登录 entry 自身（`loginSelf`，不做 fan-out），其余 node 一律按需登录；侧边栏也不再
 * 为没开过设备显示的 node 留登录入口，所以设备页是唯一入口。
 *
 * 常态是**一下都不用点**：会话钥要么还在内存里，要么能从 IndexedDB 恢复（不可导出的 WebCrypto
 * 私钥跨 document 存活），设备页那一档会自己静默登完。整页导航（`goto` / `reload`）也不再丢钥，
 * 只有钥真的没了（登出 / 过期 / 环境不支持 Ed25519 WebCrypto）才退回「登录此节点」按钮，
 * 这里顺手点掉它。
 *
 * 节点写操作由页面发起，让实际客户端按会话要求签名。
 */
export async function signInToNodeFromDevicesPage(page: Page, nodeId: string): Promise<void> {
  await openDevicesPage(page);
  const panel = page.getByTestId(`devices-node-panel-${nodeId}`);
  // node-login-<id> 同时出现在设备页与侧栏 Files 分节，必须按设备页容器收窄避免 strict mode 冲突
  const manualLogin = page.getByTestId(`devices-node-login-${nodeId}`);
  await expect(panel.or(manualLogin).first()).toBeVisible({ timeout: 60_000 });
  if (await manualLogin.isVisible()) {
    await manualLogin.getByTestId(`node-login-${nodeId}`).click();
  }
  await expect(panel).toBeVisible({ timeout: 30_000 });
}

export async function createDeviceOnNode(
  page: Page,
  _state: MeshState,
  nodeId: string,
  input: { name: string; session: string }
): Promise<string> {
  await page.getByTestId('devices-add').click();
  await page.getByTestId(`devices-add-to-${nodeId}`).click();
  await page.getByTestId('device-name-input').fill(input.name);
  await page.getByTestId('device-session-input').fill(input.session);
  const response = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      new URL(res.url()).pathname.endsWith('/api/devices') &&
      res.ok()
  );
  await page.getByTestId('device-dialog-save').click();
  const created = (await (await response).json()) as { device: { id: string } };
  await expect(page.getByTestId('device-dialog')).not.toBeVisible();
  return created.device.id;
}

export async function deleteDeviceOnNode(
  page: Page,
  state: MeshState,
  nodeId: string,
  deviceId: string
): Promise<void> {
  await page.goto(meshUrl(state, '/devices'));
  const panel = page.getByTestId(`devices-node-panel-${nodeId}`);
  await expect(panel).toBeVisible({ timeout: 30000 });
  const toggle = panel.getByTestId(`devices-node-toggle-${nodeId}`);
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false')
    await toggle.click();
  await panel.getByTestId(`device-card-actions-${deviceId}`).click();
  await page.getByTestId(`device-card-delete-${deviceId}`).click();
  await page.locator('[data-slot="alert-dialog-action"]').click();
  await expect(panel.getByTestId(`device-card-actions-${deviceId}`)).toHaveCount(0);
}
