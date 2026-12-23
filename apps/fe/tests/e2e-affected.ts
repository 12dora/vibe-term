// `bun run test:e2e:changed` 的唯一声明式映射：改动的源码 → 需要重跑的 Playwright 用例。
// owners 是仓库根相对 glob（`!` 前缀表示排除），specs 是 apps/fe/tests 下的用例 glob，
// 同一文件命中多条 entry 时取并集。用例/helper 自身的改动由 import 扫描处理，不在这里列。
// 宁可略宽也不漏：新增用例必须被某条 entry 或 SMOKE_SPECS 覆盖（e2e-affected.test.ts 守卫）。

export type AffectedEntry = { name: string; owners: string[]; specs: string[] };

// 运行时共用代码（入口、路由、gateway 启动、线协议）改动后跑的代表性用例：
// gateway WS + 前端、终端页与控制台、分栏、侧栏/tmux、设备页、mesh 三进程。
export const SMOKE_SPECS = [
  'ws-borsh-pane-route.spec.ts',
  'terminal-ui.spec.ts',
  'split-screen-desktop.spec.ts',
  'sidebar-rename.spec.ts',
  'devices.spec.ts',
  'mesh-login.spec.ts',
];

const TERMINAL_RENDER = [
  'terminal-*.spec.ts',
  'ime-fast-input.spec.ts',
  'mobile-terminal-interactions.spec.ts',
  'mobile-mouse-reporting.spec.ts',
  'split-selection-persistence.spec.ts',
  'theme-presets.spec.ts',
  'ws-borsh-history.spec.ts',
  'ws-borsh-pane-route.spec.ts',
];
const PANE_LAYOUT = [
  'split-*.spec.ts',
  'single-pane-window-switch-resize.spec.ts',
  'viewport-policy.spec.ts',
  'sidebar-click-no-pty-injection.spec.ts',
];
const KEYBOARD = ['mobile-keyboard-avoidance.spec.ts', 'keyboard-behavior-settings.spec.ts'];
// 经 gateway WS（borsh 画布协议）收发的用例
const WS_FLOW = [
  'ws-borsh-*.spec.ts',
  'theme-broadcast.spec.ts',
  'theme-propagation.spec.ts',
  'theme-notify-2031.spec.ts',
  'terminal-mouse-*.spec.ts',
  'terminal-render-regressions.spec.ts',
  ...PANE_LAYOUT,
  ...KEYBOARD,
  'mobile-terminal-interactions.spec.ts',
];
const SIDEBAR_NAV = [
  'sidebar-*.spec.ts',
  'split-*.spec.ts',
  'mobile-nav.spec.ts',
  'mobile-sidebar-*.spec.ts',
  'devices.spec.ts',
  'single-pane-window-switch-resize.spec.ts',
  'terminal-focus.spec.ts',
  'terminal-ui.spec.ts',
  'viewport-policy.spec.ts',
];
// 经设备控制台「更多」菜单、通知条触达的用例
const CONSOLE = [
  'watch.spec.ts',
  'mobile-agent-watch.spec.ts',
  'mobile-terminal-interactions.spec.ts',
  'terminal-focus.spec.ts',
  'terminal-ui.spec.ts',
  'mesh-share*.spec.ts',
];
const AGENT = ['agent-session.spec.ts', 'mobile-agent-watch.spec.ts'];
const WATCH = ['watch.spec.ts', 'mobile-agent-watch.spec.ts'];
const FILES = ['explorer.spec.ts', 'files-*.spec.ts', 'settings-files.spec.ts'];
const SETTINGS = [
  'settings*.spec.ts',
  'mobile-settings.spec.ts',
  'terminal-shortcuts.spec.ts',
  'keyboard-behavior-settings.spec.ts',
];
const DEVICES = ['devices.spec.ts', 'ssh-device-connect.spec.ts', 'mesh-local-card-*.spec.ts'];
const THEME = [
  'theme-*.spec.ts',
  'ws-borsh-theme-resize.spec.ts',
  'settings.spec.ts',
  'mobile-settings.spec.ts',
];
const MOBILE = [
  'mobile-*.spec.ts',
  'split-screen-mobile.spec.ts',
  'terminal-hyperlinks-mobile.spec.ts',
  'sidebar-close-confirm.spec.ts',
  'sidebar-resize.spec.ts',
];
const TMUX = [
  'terminal-*.spec.ts',
  'split-*.spec.ts',
  'sidebar-*.spec.ts',
  'ws-borsh-*.spec.ts',
  'theme-*.spec.ts',
  'viewport-policy.spec.ts',
  'single-pane-window-switch-resize.spec.ts',
  'ime-fast-input.spec.ts',
  'agent-session.spec.ts',
  'mobile-terminal-interactions.spec.ts',
  'mobile-keyboard-avoidance.spec.ts',
  'mobile-mouse-reporting.spec.ts',
  'mobile-sidebar-close-current.spec.ts',
];
// mesh 用例从源码拉起 relay + 两个 node（packages/app runtime + gateway），前端由入口节点托管
const MESH = ['mesh-*.spec.ts'];

export const ENTRIES: AffectedEntry[] = [
  {
    name: 'ghostty-terminal',
    owners: ['packages/ghostty-terminal/src/**'],
    specs: TERMINAL_RENDER,
  },
  {
    name: 'terminal-ui',
    owners: ['packages/terminal-ui/src/**'],
    specs: [...TERMINAL_RENDER, ...PANE_LAYOUT, ...KEYBOARD, 'ws-borsh-*.spec.ts'],
  },
  {
    name: 'mobile-ui',
    owners: [
      'packages/terminal-ui/src/components/touch/**',
      'packages/terminal-ui/src/components/useMobileTouch.ts',
      'packages/terminal-ui/src/hooks/**',
      'packages/ui/src/hooks/**',
      'apps/fe/src/components/use-narrow-layout.ts',
    ],
    specs: MOBILE,
  },
  {
    name: 'sidebar-panes',
    owners: [
      'packages/panels/src/device-tree/**',
      'packages/panels/src/device-console/**',
      'packages/panels/src/connection-indicator.tsx',
      'packages/panels/src/device-connection.ts',
      'packages/panels/src/device-status-badge*',
      'packages/ui/src/components/sidebar/**',
      'apps/fe/src/page-wrapper.tsx',
      'apps/fe/src/pages/DevicePage.tsx',
      'apps/fe/src/components/global-device-provider.tsx',
      'apps/fe/src/components/device-*',
    ],
    specs: [...SIDEBAR_NAV, ...CONSOLE],
  },
  {
    name: 'stores',
    owners: [
      'packages/stores/src/**',
      '!packages/stores/src/agent*',
      '!packages/stores/src/explorer*',
      '!packages/stores/src/file-*',
    ],
    specs: [
      ...SIDEBAR_NAV,
      'ws-borsh-*.spec.ts',
      'theme-broadcast.spec.ts',
      'theme-propagation.spec.ts',
      'mesh-login.spec.ts',
    ],
  },
  {
    name: 'agent',
    owners: [
      'packages/stores/src/agent*',
      'packages/panels/src/agent/**',
      'packages/api-client/src/agent.ts',
      'apps/gateway/src/agent/**',
      'apps/gateway/src/llm/**',
      'apps/gateway/src/api/agent*',
    ],
    specs: AGENT,
  },
  {
    name: 'watch',
    owners: [
      'packages/panels/src/watch/**',
      'packages/api-client/src/watch.ts',
      'packages/notifications/src/**',
      'apps/gateway/src/watch/**',
      'apps/fe/src/notifications/**',
      'apps/fe/src/lib/sonner-notification-sink.ts',
      'apps/fe/src/node/notification-sink.ts',
    ],
    specs: [...WATCH, 'mesh-notify.spec.ts'],
  },
  {
    name: 'files',
    owners: [
      'packages/panels/src/files/**',
      'packages/panels/src/explorer/**',
      'packages/panels/src/code-viewer/**',
      'packages/stores/src/explorer*',
      'packages/stores/src/file-*',
      'packages/api-client/src/{file*,ndjson-stream,*-transfer,ranged-download,transfer*,device-folders}.ts',
      'packages/transfer/src/**',
      'apps/gateway/src/{files,transfer}/**',
      'apps/fe/src/pages/{ExplorerPage,FilePage}.tsx',
      'apps/fe/src/pages/{explorer,file}/**',
      'apps/fe/src/pages/devices/transfer/**',
    ],
    specs: FILES,
  },
  {
    name: 'settings',
    owners: [
      'packages/panels/src/settings/**',
      'packages/api-client/src/{llm-providers,telegram,weixin,messaging-channel,terminal-shortcuts,site}.ts',
      'apps/gateway/src/{llm,telegram,weixin,messaging,settings,push}/**',
      'apps/fe/src/pages/SettingsPage.tsx',
      'apps/fe/src/pages/settings/**',
      'packages/shared/src/i18n/**',
      'apps/fe/src/i18n/**',
    ],
    specs: SETTINGS,
  },
  {
    name: 'devices',
    owners: [
      'packages/panels/src/device-management/**',
      'packages/panels/src/device-folders/**',
      'packages/api-client/src/{devices,device-folders,domain-access}.ts',
      'apps/gateway/src/{exec,db}/**',
      'apps/gateway/src/api/**',
      'apps/fe/src/pages/DevicesPage.tsx',
      'apps/fe/src/pages/devices/**',
    ],
    specs: [
      ...DEVICES,
      'settings-files.spec.ts',
      'sidebar-device-disclosure.spec.ts',
      'terminal-ui.spec.ts',
      'mesh-login.spec.ts',
    ],
  },
  {
    name: 'ws',
    owners: [
      'apps/gateway/src/ws/**',
      'apps/gateway/src/events/**',
      'packages/ws-client/src/**',
      'packages/shared/src/ws-borsh/**',
    ],
    specs: WS_FLOW,
  },
  {
    name: 'tmux',
    owners: ['apps/gateway/src/{tmux,tmux-client}/**'],
    specs: TMUX,
  },
  {
    name: 'theme',
    owners: [
      'packages/theme/src/**',
      'packages/stores/src/site*',
      'packages/stores/src/tmux-sync-theme*',
      'apps/fe/src/index.css',
      'apps/fe/src/app.css',
    ],
    specs: THEME,
  },
  {
    name: 'mesh',
    owners: [
      'apps/gateway/src/{mesh,relay,auth,tunnel,portmap}/**',
      'packages/app/src/**',
      'packages/cli/src/**',
      'packages/api-client/src/{mesh-proxy,mesh-route,notifications-mesh}.ts',
      'packages/api-client/src/{auth,relay,local}/**',
      'packages/shared/src/{relay,auth,uplink,exec-channel,net}/**',
      'apps/fe/src/{node,auth}/**',
      'apps/fe/tests/relay.{setup,teardown}.ts',
      'apps/fe/tests/helpers/relay-boot*.ts',
    ],
    specs: MESH,
  },
  {
    name: 'settings-nodes',
    owners: [
      'apps/fe/src/pages/settings/{nodes,relay,remote-access}/**',
      'apps/fe/src/pages/settings/use-node-rename-channel.ts',
    ],
    specs: ['mesh-local-card-*.spec.ts', 'mesh-node-memory-limits.spec.ts', 'mesh-login.spec.ts'],
  },
  {
    name: 'settings-notifications',
    owners: [
      'apps/fe/src/pages/settings/notifications/**',
      'apps/fe/src/pages/settings/notification-settings-tab.tsx',
    ],
    specs: ['mesh-notify.spec.ts'],
  },
  {
    name: 'settings-share',
    owners: ['apps/fe/src/pages/settings/share/**'],
    specs: ['mesh-share*.spec.ts'],
  },
  {
    name: 'settings-shell',
    owners: [
      'apps/fe/src/pages/SettingsPage.tsx',
      'apps/fe/src/pages/settings/{settings-tabs,settings-prefetch,data-prefetch,status-queries}.ts',
      'apps/fe/src/pages/settings/use-protected-status-query.ts',
      'apps/fe/src/pages/settings/components/**',
    ],
    specs: [
      'mesh-local-card-*.spec.ts',
      'mesh-node-memory-limits.spec.ts',
      'mesh-notify.spec.ts',
      'mesh-share*.spec.ts',
    ],
  },
  {
    name: 'account-security',
    owners: [
      'apps/fe/src/components/side-panels/account-security/**',
      'apps/fe/src/components/side-panels/account-security-*',
      'apps/fe/src/components/side-panels/side-panel-*',
      'apps/fe/src/components/side-panels/use-side-panel.ts',
    ],
    specs: ['mesh-passkey.spec.ts', 'mesh-login.spec.ts'],
  },
  {
    name: 'login-page',
    owners: ['apps/fe/src/pages/LoginPage.tsx', 'apps/fe/src/pages/login/**'],
    specs: [
      'mesh-login.spec.ts',
      'mesh-passkey.spec.ts',
      'mesh-share*.spec.ts',
      'mesh-local-card-shots.spec.ts',
    ],
  },
  {
    name: 'node-sidebar',
    owners: ['apps/fe/src/components/page-layouts/**'],
    specs: [...SIDEBAR_NAV, 'mesh-login.spec.ts', 'mesh-share*.spec.ts'],
  },
  {
    name: 'share',
    owners: [
      'packages/panels/src/share/**',
      'packages/shared/src/share/**',
      'packages/api-client/src/share*.ts',
      'apps/gateway/src/share/**',
      'apps/fe/src/share/**',
      'apps/fe/src/pages/SharePage.tsx',
    ],
    specs: ['mesh-share*.spec.ts'],
  },
  {
    name: 'node-memory',
    owners: [
      'apps/gateway/src/window-memory/**',
      'packages/api-client/src/{window-memory,sessions-memory}.ts',
    ],
    specs: ['mesh-node-memory-limits.spec.ts'],
  },
];

// 命中任一条即追加 SMOKE_SPECS（与 ENTRIES 取并集）：每个用例都经过的运行时共用代码。
export const SHARED_RUNTIME = [
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'tsconfig.json',
  'env/**',
  'apps/fe/{index.html,package.json,vite.config.ts,tsconfig.json,playwright.config.ts}',
  'apps/fe/vite-plugins/**',
  'apps/fe/public/**',
  'apps/fe/scripts/run-e2e.ts',
  'apps/fe/tests/global-setup.ts',
  'apps/fe/src/{main.tsx,page-modules.ts,page-wrapper.tsx,lazy-chunk.tsx,use-page-module.ts}',
  'apps/fe/src/PageLoadFallback.tsx',
  'apps/fe/src/sw/**',
  'apps/gateway/{package.json,tsconfig.json}',
  'apps/gateway/src/{index,runtime,bootstrap-env,config}.ts',
  'apps/gateway/src/{db,control}/**',
  'apps/gateway/drizzle/**',
  'packages/shared/src/{ws-borsh,contracts,env}/**',
  'packages/shared/src/index.ts',
];

// 不影响任何 e2e 用例的文件：文档、单测、实测脚本、基准、e2e 选择器自身。
export const IGNORED = [
  '**/*.md',
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.integration.ts',
  'apps/*/bench/**',
  'apps/gateway/src/test-support/**',
  'apps/fe/scripts/{check-bundle-budget,e2e-affected,e2e-changed}.ts',
  'apps/fe/tests/e2e-affected.ts',
];
