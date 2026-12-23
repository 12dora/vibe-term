// 「接入更多设备」面板：默认页（移动设备 / iOS）与两条分支的静态渲染断言。
// 无 DOM 测试环境，用 react-dom/server 静态渲染，点不了标签；换页后的内容直接渲染对应子组件。

import { afterEach, describe, expect, test } from 'bun:test';
import type { AuthModeResponse } from '@vibeterm/api-client/auth/index';
import { installWindowStorage } from '@vibeterm/stores/test-utils';
import type { AccessAddress } from './access-addresses';

installWindowStorage();

// SidebarProvider（NavLink 依赖）在构造 state 时就读 matchMedia。
(globalThis.window as unknown as { matchMedia: unknown }).matchMedia = () => ({
  matches: true,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
});

const { renderToStaticMarkup } = await import('react-dom/server');
const { MemoryRouter } = await import('react-router');
const { RuntimeProvider } = await import('@vibeterm/stores/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { SidebarProvider } = await import('@vibeterm/ui/sidebar');
const { appNodeRuntimes } = await import('@/node/node-runtimes');
const { resetMeshNodesStateForTest, setMeshNodesStateForTest } = await import('@/node/mesh-nodes');
const ConnectDevicesPanel = (await import('./connect-devices-panel')).default;
const { AddressChoiceList, MobilePlatformSteps, ScanBlock } = await import('./mobile-guide');
const { ComputerGuide } = await import('./computer-guide');
const { RelayHostSteps } = await import('./relay-host-steps');
const { SshSteps } = await import('./ssh-steps');
const { JoinSteps } = await import('./computer-join-guide');
const { resetMeshRelayStateForTest, setMeshRelayStateForTest } = await import('@/node/mesh-relay');
type ConnectMachine = Parameters<typeof RelayHostSteps>[0]['machine'];
const { ADMITTED_SESSION_TTL_MS, JoinConfirmStatus, isSessionValid, joinTokenTtlMinutes } =
  await import('./join-token');
type JoinSession = Parameters<typeof isSessionValid>[0];
const { getEnrollmentEngineState, resetEnrollmentEngineForTest, setEnrollmentEngineStateForTest } =
  await import('@/node/enrollment-engine');
const { joinCommandPreview } = await import('./join-command-preview');
const { forgetSigner } = await import('@/auth/credential-prompt');

const ORIGIN = 'http://localhost:9663';
const ENTRY = '0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e';
/** sessionStorage 冻结字段 `hubNodeId` 的夹具值（D4），不是 AuthMode 字段。 */
const HUB_NODE = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const PUBLIC_URL = 'https://node.example.com';

const MESH_MODE: AuthModeResponse = {
  mode: 'mesh',
  nodeId: ENTRY,
  uid: 'user-1',
  username: 'alice',
  kdfParams: { salt: 'AAAAAAAAAAAAAAAAAAAAAA', memory_kib: 65536, iterations: 3, parallelism: 1 },
  passkeyAvailable: false,
  passkeysForThisOrigin: false,
  rootEpoch: 0,
};

afterEach(() => {
  resetMeshNodesStateForTest();
  resetMeshRelayStateForTest();
  resetEnrollmentEngineForTest();
});

function machine(over: Partial<ConnectMachine> = {}): ConnectMachine {
  return {
    role: null,
    relayAttached: false,
    relayMode: false,
    meshEnabled: false,
    mode: null,
    relayUrl: null,
    tenantId: null,
    relayPublicUrl: null,
    hostTenantId: null,
    relayHasPassword: false,
    ...over,
  };
}

/** 步骤圆点里的编号：静态标记里就是 marker span 的文本。 */
function stepIndex(html: string, testId: string): string | null {
  const match = new RegExp(`data-testid="${testId}-marker"[^>]*>([^<]*)<`).exec(html);
  return match ? match[1] : null;
}

const RELAY_URL = 'https://relay.example.com';
const TENANT = 'aabbccddeeff00112233445566778899';
const OTHER_TENANT = 'bb'.repeat(16);

function attachRelay(): void {
  setMeshNodesStateForTest({ mode: MESH_MODE, modeLoaded: true, entryNodeId: ENTRY });
  setMeshRelayStateForTest({
    mode: 'relay',
    tenantId: TENANT,
    relays: [
      {
        url: RELAY_URL,
        priority: 1,
        online: true,
        attached: true,
        rttMs: null,
        lastError: null,
        kicked: false,
      },
    ],
    loadedAt: 1,
  });
}

function render(node: React.ReactNode): string {
  const runtime = appNodeRuntimes.get('self').runtime;
  // 地址列表走 react-query（静态渲染下查询不会发出，只会按 origin 兜底）。
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <MemoryRouter>
      <RuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <SidebarProvider>{node}</SidebarProvider>
        </QueryClientProvider>
      </RuntimeProvider>
    </MemoryRouter>
  );
}

describe('ConnectDevicesPanel', () => {
  test('默认落在「移动设备」页，给出 iOS 四步与本机当前地址的二维码', () => {
    const html = render(<ConnectDevicesPanel />);
    expect(html).toContain('data-testid="connect-devices-panel"');
    expect(html).toContain('data-testid="connect-tab-mobile"');
    expect(html).toContain('data-testid="connect-tab-computer"');
    expect(html).toContain('data-testid="connect-platform-ios"');
    expect(html).toContain('data-testid="connect-platform-android"');
    for (const step of ['address', 'scan', 'add', 'launch']) {
      expect(html).toContain(`data-testid="connect-step-ios-${step}"`);
    }
    // 数据未到、origin 是回环：只剩「当前地址」兜底并给出回环提示。
    expect(html).toContain('data-testid="connect-access-addresses"');
    expect(html).toContain('data-testid="command-block-mobile-address"');
    expect(html).toContain('data-testid="connect-qr"');
    expect(html).toContain(ORIGIN);
    expect(html).toContain('data-testid="connect-loopback-hint"');
    expect(html).toContain('connectDevices.mobile.chooseAddress.title');
    expect(html).toContain('connectDevices.mobile.scan.ios');
  });

  test('一级 / 二级都是真的 tab 组件：tablist + tab + tabpanel，未选中的页不挂载', () => {
    const html = render(<ConnectDevicesPanel />);
    expect(html.split('role="tablist"').length - 1).toBe(2);
    expect(html.split('role="tab"').length - 1).toBe(4);
    // 两层各一个当前面板：移动设备页、iOS 平台页。
    expect(html.split('role="tabpanel"').length - 1).toBe(2);
    expect(html).toContain('aria-selected="true"');
    // 未选中的分支不进 DOM。
    expect(html).not.toContain('data-testid="connect-step-install"');
    expect(html).not.toContain('data-testid="connect-step-android-add"');
    // 只有一个候选地址：这步退化成静态说明，不做成单选。
    expect(html).not.toContain('type="radio"');
  });

  test('移动设备页给出远程访问入口，链接不带 panel 参数（跳转即关面板）', () => {
    const html = render(<ConnectDevicesPanel />);
    expect(html).toContain('href="/settings?tab=remoteAccess"');
    expect(html).not.toContain('panel=connect');
  });

  test('Android 页换成 Android 的添加步骤与扫码提示', () => {
    const html = render(<MobilePlatformSteps platform="android" choice={choice(ADDRESSES)} />);
    expect(html).toContain('data-testid="connect-step-android-add"');
    expect(html).toContain('connectDevices.mobile.android.add.title');
    expect(html).toContain('connectDevices.mobile.scan.android');
    expect(html).not.toContain('connect-step-ios-add');
  });
});

const ADDRESSES: AccessAddress[] = [
  { kind: 'tunnel', url: 'https://vibeterm.example.com' },
  { kind: 'lan', url: 'http://192.168.1.20:9883' },
];

function choice(list: AccessAddress[], selectedIndex = 0) {
  return {
    list,
    loopbackHint: false,
    selected: list[selectedIndex] ?? null,
    onSelect: () => undefined,
  };
}

/** 选中的那几张地址卡的 testid。 */
function checkedAddress(html: string): (string | undefined)[] {
  return (html.match(/<div[^>]*role="radio"[^>]*>/g) ?? [])
    .filter((tag) => tag.includes('aria-checked="true"'))
    .map((tag) => tag.match(/data-testid="([^"]+)"/)?.[1]);
}

describe('移动设备页的地址选择与二维码', () => {
  test('多个候选做成一组单选：默认选中第一条，标签按种类给出', () => {
    const html = render(<AddressChoiceList {...choice(ADDRESSES)} />);
    expect(html).toContain('role="radiogroup"');
    expect(html.split('role="radio"').length - 1).toBe(2);
    expect(html).toContain('connectDevices.mobile.address.tunnel');
    expect(html).toContain('connectDevices.mobile.address.lan');
    // 第一条选中、第二条未选。
    expect(checkedAddress(html)).toEqual(['connect-address-0']);
  });

  test('新链路类型带各自的标签与 data-kind', () => {
    const html = render(
      <AddressChoiceList
        {...choice([
          { kind: 'relay', url: 'https://relay.example/n/abc' },
          { kind: 'tailscale', url: 'http://100.64.1.2:9883' },
          { kind: 'vpn', url: 'http://10.8.0.2:9883' },
        ])}
      />
    );
    expect(html).toContain('data-kind="relay"');
    expect(html).toContain('data-kind="tailscale"');
    expect(html).toContain('data-kind="vpn"');
    expect(html).toContain('connectDevices.mobile.address.tailscale');
    expect(html).toContain('connectDevices.mobile.address.vpn');
    expect(html).toContain('connectDevices.mobile.address.relay');
  });

  test('换一条地址：选中态跟着走', () => {
    const html = render(<AddressChoiceList {...choice(ADDRESSES, 1)} />);
    expect(checkedAddress(html)).toEqual(['connect-address-1']);
  });

  test('只有一个候选时退化成静态说明，地址仍然摆出来', () => {
    const html = render(<AddressChoiceList {...choice([ADDRESSES[1]])} />);
    expect(html).not.toContain('role="radio"');
    expect(html).toContain('connectDevices.mobile.chooseAddress.single');
    expect(html).toContain('http://192.168.1.20:9883');
  });

  test('二维码内容随选中的地址变化，命令块同步给出可手输的地址', () => {
    const first = render(<ScanBlock platform="ios" url={ADDRESSES[0].url} />);
    const second = render(<ScanBlock platform="ios" url={ADDRESSES[1].url} />);
    expect(first).toContain('data-testid="connect-qr"');
    expect(first).toContain(ADDRESSES[0].url);
    expect(second).toContain(ADDRESSES[1].url);
    // 二维码本身也变了（同一份 SVG 路径说明没跟着选中项走）。
    const path = (html: string) => html.slice(html.indexOf('<svg'), html.indexOf('</svg>'));
    expect(path(first)).not.toBe(path(second));
  });

  test('没有任何候选地址时不渲染二维码', () => {
    const html = render(<ScanBlock platform="ios" url={null} />);
    expect(html).not.toContain('data-testid="connect-qr"');
    expect(html).not.toContain('data-testid="command-block-mobile-address"');
  });
});

describe('ComputerGuide 的路径选择', () => {
  test('两条路径都在第一步给出，附一行说明', () => {
    const html = render(<ComputerGuide />);
    expect(html).toContain('data-testid="connect-step-path"');
    for (const path of ['relay', 'ssh']) {
      expect(html).toContain(`data-testid="connect-path-${path}"`);
      expect(html).toContain(`data-testid="connect-path-hint-${path}"`);
      expect(html).toContain(`connectDevices.computer.path.hint.${path}`);
    }
    expect(html).not.toContain('data-testid="connect-path-hub"');
  });

  test('未组网：默认落在「经中继 → 本机自建中继」，不出现安装步骤', () => {
    const html = render(<ComputerGuide />);
    expect(html).toContain('data-testid="connect-side-relay-join"');
    expect(html).toContain('data-testid="connect-side-relay-host"');
    for (const step of ['setup', 'password', 'enroll', 'invite']) {
      expect(html).toContain(`data-testid="connect-step-relay-${step}"`);
    }
    expect(html).toContain('data-testid="connect-step-ports"');
    expect(html).not.toContain('data-testid="connect-step-install"');
    expect(html).not.toContain('data-testid="connect-step-join-uplink"');
    // 未选中的路径不进 DOM。
    expect(html).not.toContain('data-testid="connect-step-host-entry"');
    expect(html).not.toContain('data-testid="connect-step-ssh-add"');
  });

  test('本机已作为 mesh 成员但尚未挂中继：默认落在「经中继 → 本机自建中继」', () => {
    setMeshNodesStateForTest({ mode: MESH_MODE, modeLoaded: true, entryNodeId: ENTRY });
    const html = render(<ComputerGuide />);
    expect(html).toContain('data-testid="connect-side-relay-join"');
    expect(html).toContain('data-testid="connect-side-relay-host"');
    expect(html).toContain('data-testid="connect-step-relay-setup"');
    expect(html).not.toContain('data-testid="connect-path-hub"');
  });

  test('本机走中继：默认落在「经中继 → 加入已有中继」，给中继地址与租户编号', () => {
    attachRelay();
    const html = render(<ComputerGuide />);
    expect(html).toContain('data-testid="connect-step-install"');
    expect(html).toContain('connectDevices.computer.join.uplink.relayUrl');
    expect(html).toContain(RELAY_URL);
    expect(html).toContain('data-testid="command-block-join-tenant-id"');
    expect(html).toContain(`vibeterm relay join &#x27;${RELAY_URL}&#x27; --tenant ${TENANT}`);
  });

  test('多条中继：地址、租户编号与两条命令都出自主中继那一台', () => {
    const sh = { url: 'https://sh.example.com', tenantId: 'aa'.repeat(16) };
    const jp = { url: 'https://jp.example.com', tenantId: 'bb'.repeat(16) };
    const topLevelTenant = 'cc'.repeat(16);
    const row = { online: true, attached: true, rttMs: null, lastError: null, kicked: false };
    setMeshNodesStateForTest({ mode: MESH_MODE, modeLoaded: true, entryNodeId: ENTRY });
    setMeshRelayStateForTest({
      mode: 'relay',
      tenantId: topLevelTenant,
      multiAttach: true,
      relays: [
        { ...row, ...sh, priority: 0, role: 'secondary' },
        { ...row, ...jp, priority: 1, role: 'primary' },
      ],
      loadedAt: 1,
    });
    const html = render(<ComputerGuide />);
    expect(html).toContain(`vibeterm relay join &#x27;${jp.url}&#x27; --tenant ${jp.tenantId}`);
    const block = (testId: string) =>
      new RegExp(`data-testid="command-block-${testId}"[^>]*>([^<]*)<`).exec(html)?.[1] ?? '';
    expect(block('join-uplink-url')).toBe(jp.url);
    expect(block('join-tenant-id')).toBe(jp.tenantId);
    // 加入码命令（生成前的预览）与密码加入指向同一台。
    expect(block('join')).toContain(jp.url);
    expect(html).not.toContain(sh.url);
    expect(html).not.toContain(sh.tenantId);
    expect(html).not.toContain(topLevelTenant);
  });

  test('一级 tab 之下再套一层二级 tab，两层各只挂当前面板', () => {
    const html = render(<ComputerGuide />);
    expect(html.split('role="tablist"').length - 1).toBe(2);
    expect(html.split('role="tab"').length - 1).toBe(4);
    expect(html.split('role="tabpanel"').length - 1).toBe(2);
  });
});

describe('本机自建中继的三步', () => {
  test('本机还不是中继：四步待办，给出多节点互联入口', () => {
    const html = render(<RelayHostSteps machine={machine()} onSwitchToJoin={() => undefined} />);
    expect(html).toContain('connectDevices.computer.relayHost.setup.description');
    expect(html).toContain('data-testid="connect-relay-setup-requirement"');
    expect(html).toContain('data-testid="connect-relay-setup-link"');
    expect(html).toContain('href="/settings?tab=nodes"');
    // 还不是中继：不给中继管理的死链。
    expect(html).not.toContain('data-testid="connect-relay-password-link"');
    expect(html).not.toContain('data-step-state="done"');
    expect(html.split('data-step-state="todo"').length - 1).toBe(5);
    expect(stepIndex(html, 'connect-step-relay-setup')).toBe('2');
    expect(stepIndex(html, 'connect-step-ports')).toBe('3');
    expect(stepIndex(html, 'connect-step-relay-enroll')).toBe('5');
    expect(stepIndex(html, 'connect-step-relay-invite')).toBe('6');
  });

  test('本机已是中继但没设接入密码：第一步打勾，第二步给中继管理入口', () => {
    const html = render(
      <RelayHostSteps
        machine={machine({ role: 'relay,node', relayPublicUrl: RELAY_URL })}
        onSwitchToJoin={() => undefined}
      />
    );
    expect(html.split('data-step-state="done"').length - 1).toBe(1);
    expect(html).toContain('data-testid="command-block-relay-public-url"');
    expect(html).toContain(RELAY_URL);
    expect(html).toContain('data-testid="connect-relay-password-link"');
    expect(html).toContain('href="/settings?tab=relay"');
  });

  test('中继与接入密码都就绪、本机还没接进去：给出「接入本机中继」这一步，先不放去加入', () => {
    const html = render(
      <RelayHostSteps
        machine={machine({ role: 'relay', relayPublicUrl: RELAY_URL, relayHasPassword: true })}
        onSwitchToJoin={() => undefined}
      />
    );
    expect(html.split('data-step-state="done"').length - 1).toBe(2);
    expect(html).toContain('data-testid="connect-relay-password-done"');
    expect(html).toContain('connectDevices.computer.relayHost.enroll.description');
    expect(html).toContain('data-testid="connect-relay-enroll-link"');
    expect(html).toContain(`vibeterm relay enroll &#x27;${RELAY_URL}&#x27;`);
    // 没有租户编号，加入步骤给不出可执行的命令。
    expect(html).toContain('connectDevices.computer.relayHost.invite.blocked');
    expect(html).not.toContain('data-testid="connect-relay-goto-join"');
  });

  test('本机已接入自己的中继：三步打勾，租户编号可复制，可直接去加入', () => {
    const html = render(
      <RelayHostSteps
        machine={machine({
          role: 'relay,node',
          relayPublicUrl: RELAY_URL,
          relayHasPassword: true,
          relayMode: true,
          relayAttached: true,
          tenantId: OTHER_TENANT,
          hostTenantId: TENANT,
        })}
        onSwitchToJoin={() => undefined}
      />
    );
    expect(html.split('data-step-state="done"').length - 1).toBe(3);
    const tenant = /data-testid="command-block-relay-tenant-id"[^>]*>([^<]*)</.exec(html)?.[1];
    expect(tenant).toBe(TENANT);
    // 加入目标是另一台中继时，它的编号不能配到本机中继的地址旁边。
    expect(html).not.toContain(OTHER_TENANT);
    expect(html).toContain('connectDevices.computer.relayHost.invite.description');
    expect(html).toContain('data-testid="connect-relay-goto-join"');
  });

  test('本机只是别的中继的租户、还没接进自己的中继：接入这一步仍是待办，不借别台的租户编号', () => {
    const html = render(
      <RelayHostSteps
        machine={machine({
          role: 'relay,node',
          relayPublicUrl: RELAY_URL,
          relayHasPassword: true,
          relayMode: true,
          relayAttached: true,
          relayUrl: 'https://jp.example.com',
          tenantId: OTHER_TENANT,
        })}
        onSwitchToJoin={() => undefined}
      />
    );
    expect(html.split('data-step-state="done"').length - 1).toBe(2);
    expect(html).not.toContain('data-testid="command-block-relay-tenant-id"');
    expect(html).not.toContain(OTHER_TENANT);
    expect(html).toContain(`vibeterm relay enroll &#x27;${RELAY_URL}&#x27;`);
    expect(html).toContain('connectDevices.computer.relayHost.invite.blocked');
    expect(html).not.toContain('data-testid="connect-relay-goto-join"');
  });

  test('已是中继却没有对外地址：明确说别的机器加不进来', () => {
    const html = render(
      <RelayHostSteps machine={machine({ role: 'relay' })} onSwitchToJoin={() => undefined} />
    );
    expect(html).toContain('data-testid="connect-relay-missing-url"');
    expect(html).toContain('connectDevices.computer.relayHost.setup.missingUrl');
  });
});

describe('SSH 直连', () => {
  test('一句说明 + 一步添加设备，编号接在选择之后', () => {
    const html = render(<SshSteps />);
    expect(html).toContain('data-testid="connect-ssh-intro"');
    expect(html).toContain('connectDevices.computer.ssh.description');
    expect(html).toContain('data-testid="connect-step-ssh-add"');
    expect(html).toContain('data-testid="connect-ssh-add"');
    expect(html).toContain('data-testid="connect-ssh-note"');
    expect(stepIndex(html, 'connect-step-ssh-add')).toBe('2');
  });
});

describe('放行端口步骤', () => {
  test('本机自建中继：设为中继之后列出 TURN 与公网入口默认口', () => {
    const html = render(<RelayHostSteps machine={machine()} onSwitchToJoin={() => undefined} />);
    expect(html).toContain('data-testid="connect-step-ports"');
    expect(html).toContain('connectDevices.ports.title');
    expect(html).toContain('connectDevices.ports.desc');
    expect(html).toContain('data-testid="connect-port-public-https"');
    expect(html).toContain('443/tcp');
    // TURN 控制口与中继段并成一行
    expect(html).toContain('data-testid="connect-port-turn-control"');
    expect(html).toContain('40000-40049/udp');
    expect(html).not.toContain('data-testid="connect-port-turn-relay"');
    expect(html).toContain('ports.purpose.turn-control');
  });

  test('加入路径：安装之后列出节点直连与 P2P 段，不含 TURN', () => {
    attachRelay();
    const html = render(<ComputerGuide />);
    expect(html).toContain('data-testid="connect-step-install"');
    expect(stepIndex(html, 'connect-step-ports')).toBe('3');
    expect(html).toContain('39001/tcp');
    expect(html).toContain('40000-40099/udp');
    expect(html).not.toContain('data-testid="connect-port-turn-control"');
    expect(html).not.toContain('data-testid="connect-port-public-https"');
  });
});

describe('加入码折叠区', () => {
  // i18n 未初始化，`t()` 原样返回 key：占位符断言直接用 key 字符串。
  const TOKEN_KEY = 'connectDevices.computer.join.run.tokenPlaceholder';
  const NAME_KEY = 'connectDevices.computer.join.run.namePlaceholder';

  test('还没挂上中继：加入码折叠区整块不出现', () => {
    const html = render(<JoinSteps machine={machine()} />);
    expect(html).not.toContain('data-testid="connect-join-token-advanced"');
    expect(html).not.toContain('data-testid="connect-join-generate"');
  });

  test('已挂中继：给出节点名输入与生成按钮，预览命令用中继地址', () => {
    attachRelay();
    const html = render(
      <JoinSteps
        machine={machine({
          meshEnabled: true,
          relayMode: true,
          relayAttached: true,
          relayUrl: RELAY_URL,
          tenantId: TENANT,
        })}
      />
    );
    expect(html).toContain('data-testid="connect-join-name"');
    expect(html).toContain('data-testid="connect-join-generate"');
    expect(html).toContain('nodes.enrollment.create');
    expect(html).toContain('connectDevices.computer.join.token.meshDescription');
    expect(html).toContain('relay.example.com');
    expect(html).toContain(
      `VIBETERM_RELAY_JOIN_TOKEN=&#x27;${TOKEN_KEY}&#x27; vibeterm relay join`
    );
    expect(html).toContain(`--name ${NAME_KEY}`);
    expect(html).not.toContain('--token');
    expect(html).toContain('data-testid="connect-join-generate"');
    expect(html).not.toContain('data-testid="connect-join-generate" disabled');
  });

  test('已挂中继但没有可信对外地址：只给设置入口，不给生成按钮', () => {
    setMeshNodesStateForTest({ mode: MESH_MODE, modeLoaded: true, entryNodeId: ENTRY });
    setMeshRelayStateForTest({
      mode: 'relay',
      tenantId: TENANT,
      relays: [
        {
          url: 'ftp://relay.example.com',
          priority: 1,
          online: true,
          attached: true,
          rttMs: null,
          lastError: null,
          kicked: false,
        },
      ],
      loadedAt: 1,
    });
    const html = render(
      <JoinSteps machine={machine({ meshEnabled: true, relayMode: true, tenantId: TENANT })} />
    );
    expect(html).toContain('data-testid="connect-join-no-url"');
    expect(html).toContain('nodes.enrollment.missingRelayUrl');
    expect(html).not.toContain('data-testid="connect-join-generate"');
    expect(html).toContain('href="/settings?tab=nodes"');
  });
});

describe('joinCommandPreview', () => {
  test('形状与真实命令一致：未知对外地址退回示例地址，节点名为空时用占位符', () => {
    expect(
      joinCommandPreview({
        publicUrl: null,
        name: '',
        tokenPlaceholder: '<join-token>',
        namePlaceholder: '<node-name>',
      })
    ).toBe(
      "VIBETERM_RELAY_JOIN_TOKEN='<join-token>' vibeterm relay join 'https://vibeterm.example.com' --name <node-name>"
    );
  });

  test('可信对外地址与输入的节点名实时进命令，节点名按真实命令的规则引用', () => {
    expect(
      joinCommandPreview({
        publicUrl: PUBLIC_URL,
        name: '  my node  ',
        tokenPlaceholder: '<join-token>',
        namePlaceholder: '<node-name>',
      })
    ).toBe(
      `VIBETERM_RELAY_JOIN_TOKEN='<join-token>' vibeterm relay join '${PUBLIC_URL}' --name 'my node'`
    );
  });

  test('不可信的对外地址一律不进命令（畸形值等于命令注入）', () => {
    expect(
      joinCommandPreview({
        publicUrl: 'https://node.example; touch /tmp/pwn',
        name: 'a',
        tokenPlaceholder: '<t>',
        namePlaceholder: '<n>',
      })
    ).toBe(
      "VIBETERM_RELAY_JOIN_TOKEN='<t>' vibeterm relay join 'https://vibeterm.example.com' --name a"
    );
  });
});

describe('JoinSteps 步骤 6「确认加入」', () => {
  const PENDING = {
    hubEnrollmentId: 'e-1',
    enrollPk: 'pk',
    authorizationBytes: 'a',
    authorizationSig: 's',
    exp: 1_700_000_600_000,
    name: 'studio',
    createdAt: 1_700_000_000_000,
  };

  const SESSION: JoinSession = {
    id: 'e-1',
    enrollPk: 'pk',
    createdAt: PENDING.createdAt,
    exp: PENDING.exp,
    uid: 'user-1',
    hubNodeId: HUB_NODE,
    admitted: false,
    admittedAt: null,
    nodeId: null,
  };

  type Enrollment = Parameters<typeof JoinConfirmStatus>[0]['enrollment'];

  function confirmStatus(
    patch: Parameters<typeof setEnrollmentEngineStateForTest>[0],
    session: JoinSession = SESSION,
    over: Partial<Enrollment> = {}
  ): string {
    setEnrollmentEngineStateForTest(patch);
    const enrollment = {
      meshEnabled: true,
      uplinkWritable: true,
      session,
      engine: getEnrollmentEngineState(),
      confirmManually: () => undefined,
      confirmReady: true,
      passkeyTwice: { twoStep: true, passkeysAvailable: false },
      ...over,
    } as unknown as Enrollment;
    return render(<JoinConfirmStatus enrollment={enrollment} />);
  }

  /** 确认按钮的开标签：禁用与否只认 React 渲染出的 `disabled=""`（class 里本来就有 `disabled:`）。 */
  function confirmButton(html: string): string {
    const at = html.indexOf('data-testid="connect-join-confirm"');
    expect(at).toBeGreaterThan(-1);
    return html.slice(html.lastIndexOf('<button', at), html.indexOf('>', at) + 1);
  }

  test('等待中：只有「等待新节点加入」，没有确认按钮', () => {
    const html = confirmStatus({});
    expect(html).toContain('data-testid="connect-join-pending"');
    expect(html).toContain('nodes.enrollment.pending');
    expect(html).not.toContain('data-testid="connect-join-confirm"');
    expect(html).not.toContain('data-testid="connect-join-code"');
  });

  test('证书已到：亮出确认码与核对提示，并给出「确认加入」按钮', () => {
    const html = confirmStatus({ certificateSasById: { 'e-1': '1234-5678' } });
    expect(html).toContain('data-testid="connect-join-code-value"');
    expect(html).toContain('1234-5678');
    expect(html).toContain('nodes.enrollment.code.label');
    expect(html).toContain('nodes.enrollment.code.hint');
    expect(html).toContain('data-testid="connect-join-confirm"');
    expect(html).toContain('nodes.enrollment.confirmPending');
    expect(confirmButton(html)).not.toContain('disabled=""');
  });

  test('中继状态还没拉到：确认按钮禁用并转圈——此时还不知道有没有第二步', () => {
    const html = confirmStatus({ certificateSasById: { 'e-1': '1234-5678' } }, SESSION, {
      confirmReady: false,
    });
    expect(confirmButton(html)).toContain('disabled=""');
    expect(html).toContain('animate-spin');
    expect(html).toContain('nodes.enrollment.confirmPending');
  });

  test('有第二步且会用到 passkey：按钮旁常驻「需验证两次」；只能用密码则不提示', () => {
    const HINT = 'data-testid="connect-join-passkey-twice"';
    // 复用窗口为空：提示只跟着入口有没有 passkey 走。
    forgetSigner();
    const withPasskeys = confirmStatus({ certificateSasById: { 'e-1': '1234-5678' } }, SESSION, {
      passkeyTwice: { twoStep: true, passkeysAvailable: true },
    });
    expect(withPasskeys).toContain(HINT);
    expect(withPasskeys).toContain('auth.credential.passkeyTwice');
    expect(confirmStatus({ certificateSasById: { 'e-1': '1234-5678' } })).not.toContain(HINT);
    const singleStep = confirmStatus({ certificateSasById: { 'e-1': '1234-5678' } }, SESSION, {
      passkeyTwice: { twoStep: false, passkeysAvailable: true },
    });
    expect(singleStep).not.toContain(HINT);
    // 还没到能点确认的时候（证书未到）不提前说。
    const waiting = confirmStatus({ certificateSasById: {} }, SESSION, {
      passkeyTwice: { twoStep: true, passkeysAvailable: true },
    });
    expect(waiting).not.toContain(HINT);
  });

  test('relayAck 未确认：文案与按钮都换成重试', () => {
    const html = confirmStatus({ unconfirmedIds: ['e-1'] });
    expect(html).toContain('nodes.enrollment.relayNotConfirmed');
    expect(html).toContain('nodes.enrollment.retry');
  });

  test('已加入：只剩「已加入」提示', () => {
    const html = confirmStatus({ admittedIds: ['e-1'] });
    expect(html).toContain('data-testid="connect-join-admitted"');
    expect(html).toContain('connectDevices.computer.join.confirm.done');
    expect(html).not.toContain('data-testid="connect-join-confirm"');
  });

  const progress = (phase: 'admitting' | 'distributing' | 'done' | 'keyPending') => ({
    'e-1': { phase, steps: 2 as const, name: 'studio', nodeId: null },
  });

  test('第一步进行中：确认按钮标出「1/2」', () => {
    const html = confirmStatus({
      certificateSasById: { 'e-1': '1234-5678' },
      busyIds: ['e-1'],
      progressById: progress('admitting'),
    });
    expect(html).toContain('data-testid="connect-join-confirm"');
    expect(html).toContain('nodes.enrollment.step.admit');
  });

  test('第二步进行中：标出「2/2」，还不说已加入', () => {
    const html = confirmStatus({ admittedIds: ['e-1'], progressById: progress('distributing') });
    expect(html).toContain('data-testid="connect-join-progress"');
    expect(html).toContain('nodes.enrollment.step.memberKey');
    expect(html).not.toContain('data-testid="connect-join-admitted"');
  });

  test('成员密钥没下发：不报成功，说清还差哪一步并给补发按钮', () => {
    const html = confirmStatus({ admittedIds: ['e-1'], progressById: progress('keyPending') });
    expect(html).toContain('nodes.enrollment.memberKeyPending');
    expect(html).toContain('data-testid="connect-join-progress-resend"');
    expect(html).not.toContain('data-testid="connect-join-admitted"');
    expect(html).not.toContain('data-testid="connect-join-progress-reason"');
  });

  test('成员密钥下发失败：句后跟上原因', () => {
    const failed = { 'e-1': { ...progress('keyPending')['e-1'], keyError: 'RELAY_OFFLINE' } };
    const html = confirmStatus({ admittedIds: ['e-1'], progressById: failed });
    expect(html).toMatch(/role="alert"[^>]*data-testid="connect-join-progress-reason"/);
    expect(html).toContain('RELAY_OFFLINE');
  });

  test('两步都落账：才显示「已加入」', () => {
    const html = confirmStatus({ admittedIds: ['e-1'], progressById: progress('done') });
    expect(html).toContain('data-testid="connect-join-admitted"');
    expect(html).not.toContain('data-testid="connect-join-progress"');
  });

  test('确认失败：行内给出原因，按钮换成重试', () => {
    const html = confirmStatus({
      certificateSasById: { 'e-1': '1234-5678' },
      failureById: { 'e-1': 'nodes.enrollment.admitFailed' },
    });
    expect(html).toMatch(/data-testid="connect-join-failure"[^>]*role="alert"/);
    expect(html).toContain('nodes.enrollment.admitFailed');
    expect(html).toContain('nodes.enrollment.retry');
  });

  test('证书判定失败：给出与设置页同一条错误文案', () => {
    const html = confirmStatus({ invalidById: { 'e-1': 'nodes.enrollment.badCertSig' } });
    expect(html).toContain('data-testid="connect-join-invalid"');
    expect(html).toContain('nodes.enrollment.badCertSig');
  });

  test('刷新后引擎投影没了，会话里的「已加入」标记仍然显示', () => {
    const html = confirmStatus({}, { ...SESSION, admitted: true, admittedAt: PENDING.createdAt });
    expect(html).toContain('data-testid="connect-join-admitted"');
    expect(html).not.toContain('data-testid="connect-join-confirm"');
  });

  test('本次会话还没有 enrollment 时什么都不渲染', () => {
    const enrollment = {
      session: null,
      engine: getEnrollmentEngineState(),
      confirmManually: () => undefined,
    } as unknown as Parameters<typeof JoinConfirmStatus>[0]['enrollment'];
    const html = render(<JoinConfirmStatus enrollment={enrollment} />);
    expect(html).not.toContain('data-testid="connect-join-pending"');
    expect(html).not.toContain('data-testid="connect-join-admitted"');
  });

  test('加入码有效期由 pending 自身反推，不写死', () => {
    expect(joinTokenTtlMinutes(PENDING)).toBe(10);
    expect(joinTokenTtlMinutes({ ...PENDING, exp: PENDING.createdAt + 90_000 })).toBe(2);
    expect(joinTokenTtlMinutes({ ...PENDING, exp: PENDING.createdAt })).toBe(1);
  });
});

describe('isSessionValid', () => {
  const NOW = 1_700_000_100_000;
  const SESSION: JoinSession = {
    id: 'e-1',
    enrollPk: 'pk',
    createdAt: 1_700_000_000_000,
    exp: 1_700_000_600_000,
    uid: 'user-1',
    hubNodeId: HUB_NODE,
    admitted: false,
    admittedAt: null,
    nodeId: null,
  };
  const PENDING = {
    hubEnrollmentId: 'e-1',
    enrollPk: 'pk',
    authorizationBytes: 'a',
    authorizationSig: 's',
    exp: 1_700_000_600_000,
    name: null,
    createdAt: 1_700_000_000_000,
  };
  const IDENTITY = { ready: true, uid: 'user-1', hubNodeId: HUB_NODE, nodeIds: null };

  function check(
    session: JoinSession,
    over: Partial<Parameters<typeof isSessionValid>[1]> = {}
  ): boolean {
    return isSessionValid(session, {
      identity: IDENTITY,
      pendings: [PENDING],
      admittedByEngine: false,
      now: NOW,
      ...over,
    });
  }

  test('未加入：id + enrollPk + createdAt 三样都要对上权威 pending', () => {
    expect(check(SESSION)).toBe(true);
    expect(check({ ...SESSION, enrollPk: 'other' })).toBe(false);
    expect(check({ ...SESSION, createdAt: 1 })).toBe(false);
    expect(check(SESSION, { pendings: [] })).toBe(false);
  });

  test('换了账号或换了身份绑定：这条会话一律作废', () => {
    expect(check({ ...SESSION, uid: 'user-2' })).toBe(false);
    expect(check({ ...SESSION, hubNodeId: 'other-hub' })).toBe(false);
    expect(check({ ...SESSION, uid: null })).toBe(false);
  });

  test('已加入的标记 24 小时后过期', () => {
    const admitted = { ...SESSION, admitted: true, admittedAt: NOW - 60_000 };
    expect(check(admitted, { pendings: [] })).toBe(true);
    expect(
      check({ ...admitted, admittedAt: NOW - ADMITTED_SESSION_TTL_MS - 1 }, { pendings: [] })
    ).toBe(false);
  });

  test('成员集拿得到时顺带对账：节点已经不在 mesh 里就不再说「已加入」', () => {
    const admitted = { ...SESSION, admitted: true, admittedAt: NOW, nodeId: 'node-a' };
    expect(
      check(admitted, {
        pendings: [],
        identity: { ...IDENTITY, nodeIds: ['node-a', 'node-b'] },
      })
    ).toBe(true);
    expect(check(admitted, { pendings: [], identity: { ...IDENTITY, nodeIds: ['node-b'] } })).toBe(
      false
    );
    // 列表还没加载出来（null）时不做判断，只按时效。
    expect(check(admitted, { pendings: [] })).toBe(true);
  });

  test('引擎刚刚 admit、pending 已被删：会话立刻按已加入处理', () => {
    expect(check(SESSION, { pendings: [], admittedByEngine: true })).toBe(true);
  });
});
