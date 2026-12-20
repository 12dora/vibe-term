import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { PRODUCT_NAME, formatDisplayVersion } from '@vibeterm/shared';
import {
  type CSSProperties,
  type ComponentType,
  StrictMode,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { Navigate, Outlet, RouterProvider, createBrowserRouter } from 'react-router';
import type { ToasterProps } from 'sonner';
import { ensureI18nRest, i18nReady } from './i18n';
import './index.css';

// 浏览器 console 打印 monorepo 版本（非 production 带 _dev 后缀）
console.info(`${PRODUCT_NAME} ${formatDisplayVersion(__MONOREPO_VERSION__, __IS_PROD__)}`);
setDefaultClientVersion(formatDisplayVersion(__MONOREPO_VERSION__, __IS_PROD__));

import { isAuthTransitionActive } from '@/auth/auth-transition';
import { createLoginRedirect } from '@/auth/login-redirect';
import { RouteErrorElement } from '@/components/app-error-boundary';
import { FlowBridges } from '@/components/flow-bridges';
import { MasterKeyNotice } from '@/components/master-key-notice';
import { AppSidebar } from '@/components/page-layouts/components/app-sidebar';
import { SidePanelHost } from '@/components/side-panels/side-panel-host';
import { StandaloneLanding } from '@/components/standalone-landing';
import {
  readNetworkInformation,
  scheduleIdle,
  startIdleChunkPreload,
  startupPreloadGate,
} from '@/lib/chunk-preload';
import { useAppMonoFont } from '@/lib/fonts/useAppMonoFont';
import { notifyFirstTerminalPaint } from '@/node/mesh-events';
import { MeshNodesResident } from '@/node/mesh-nodes-resident';
import { NodeRouteGate, NodeRuntimeBoundary, useRouteNodeId } from '@/node/node-runtime-boundary';
import { NodeRuntimeScope } from '@/node/node-runtime-scope';
import { appNodeRuntimes, nodeQueryClient } from '@/node/node-runtimes';
import { RelayMetaKeyResident } from '@/node/relay-meta-key-resident';
import { EntryNotifyToastsInit } from '@/notifications/entry-notify-toasts';
import {
  IDLE_PRELOAD_PAGE_MODULES,
  devicePageModule,
  devicesPageModule,
  explorerPageModule,
  filePageModule,
  loginPageModule,
  settingsPageModule,
} from '@/page-modules';
import { PageWrapper } from '@/page-wrapper';
import { LoginCodeDialogHost } from '@/pages/settings/nodes/management/login-code-host';
import { NODE_SHARE_ROUTE_PATH, SHARE_ROUTE_PATH, isSharePathname } from '@/share/share-route';
import { ShareRouteElement } from '@/share/share-route-element';
import { browserAccessGateDeps, installAccessGateGuards } from '@/sw/access-gate-recovery';
import { setupServiceWorker } from '@/sw/register';
import { installSessionInterceptor } from '@vibeterm/api-client/auth/index';
import { addResponseHook } from '@vibeterm/api-client/client';
import { ConnectionIndicator } from '@vibeterm/panels';
import {
  SettingsEventsInit,
  TerminalShortcutsScopeContext,
} from '@vibeterm/panels/settings/events';
import { WatchEventsInit } from '@vibeterm/panels/watch';
import {
  EXPLORER_ROUTE,
  SELF_NODE_ID,
  migrateLocalStorageKey,
  useNodeRuntime,
} from '@vibeterm/stores';
import { RuntimeProvider, useRuntime, useUIStore } from '@vibeterm/stores/react';
import { whenFirstTerminalScreenPainted } from '@vibeterm/terminal-ui/components/hooks/terminal-surface-lifecycle-signal';
import { useKeyboardAvoidance } from '@vibeterm/terminal-ui/hooks/use-keyboard-avoidance';
import { applyThemePreset, isThemePreset } from '@vibeterm/theme';
import { SidebarInset, SidebarProvider, useSidebar } from '@vibeterm/ui/sidebar';
import { markToasterReady } from '@vibeterm/ui/toast';
import { setDefaultClientVersion } from '@vibeterm/ws-client';

// 宿主级 UI 偏好的裸 key。下面两个防 FOUC 的读取跑在 UIStore 建立之前，
// 因此改名迁移必须先在这里做一次（migrateStorageKey 幂等，UIStore 再迁一次是空操作）。
const HOST_UI_STORAGE_KEY = 'vibeterm-ui';
migrateLocalStorageKey('tmex-ui', HOST_UI_STORAGE_KEY);

function applyInitialTheme(): void {
  try {
    const raw = localStorage.getItem(HOST_UI_STORAGE_KEY);
    if (!raw) {
      document.documentElement.classList.add('dark');
      return;
    }

    const parsed = JSON.parse(raw) as { state?: { theme?: unknown } } | null;
    const theme = parsed?.state?.theme;
    const isDark = theme === 'dark' || theme === undefined;
    document.documentElement.classList.toggle('dark', isDark);
  } catch {
    document.documentElement.classList.add('dark');
  }
}

applyInitialTheme();

// 主题预设（dormant preset 激活机制）：初始从持久化状态应用，变更时跟随。
// UI 偏好是宿主级的（所有 node 共用一个 UIStore），因此这里直接读裸 key。
function applyInitialThemePreset(): void {
  try {
    const raw = localStorage.getItem(HOST_UI_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as { state?: { themePreset?: unknown } }) : null;
    const preset = parsed?.state?.themePreset;
    applyThemePreset(isThemePreset(preset) ? preset : null);
  } catch {
    applyThemePreset(null);
  }
}

applyInitialThemePreset();

// 主题预设跟随共享 UI store（原先是模块级 useUIStore.subscribe，绑死默认 runtime）。
function ThemePresetSync() {
  const themePreset = useUIStore((state) => state.themePreset);
  useEffect(() => {
    applyThemePreset(themePreset);
  }, [themePreset]);
  return null;
}

// iOS 26+ standalone: Safari 从 body 背景色推导状态栏颜色。
// Android Chrome: 从 <meta name="theme-color"> 读取，支持运行时动态修改。
// 侧边栏（mobile Sheet）展开时切到 --sidebar，关闭时回到 --background。
function StatusBarSync() {
  const { openMobile } = useSidebar();
  const theme = useUIStore((state) => state.theme);
  // 预设主题会改写 --background/--sidebar，故 themePreset 变化也要重算状态栏颜色
  const themePreset = useUIStore((state) => state.themePreset);

  // biome-ignore lint/correctness/useExhaustiveDependencies: theme/themePreset 改写 CSS 变量，虽未在 effect 内引用，但其变化必须触发状态栏颜色重算
  useEffect(() => {
    const cssVar = openMobile ? '--sidebar' : '--background';
    document.body.style.backgroundColor = `var(${cssVar})`;

    const updateMeta = () => {
      const computed = getComputedStyle(document.body).backgroundColor;
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', computed);
    };

    requestAnimationFrame(updateMeta);
  }, [openMobile, theme, themePreset]);

  return null;
}

/** Toaster 加载失败的就地重试上限；再失败就放弃（吐司弹不出来，不该拖垮整页）。 */
const MAX_TOASTER_LOAD_RETRIES = 2;

/**
 * sonner 只在首帧之后才挂：Toaster 一个字节都不参与首屏渲染，首个 effect 里就发起 import，
 * 早于任何用户操作与网络回包，`toast()` 不会因为订阅者未就位而丢消息。
 */
function useDeferredToaster(): ComponentType<ToasterProps> | null {
  const [Toaster, setToaster] = useState<ComponentType<ToasterProps> | null>(null);

  useEffect(() => {
    let cancelled = false;
    let attempt = 0;
    const load = () => {
      void import('sonner').then(
        (module) => {
          if (!cancelled) setToaster(() => module.Toaster);
        },
        () => {
          attempt += 1;
          if (!cancelled && attempt <= MAX_TOASTER_LOAD_RETRIES) load();
        }
      );
    };
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  return Toaster;
}

// Toaster 跟随 app 主题（默认未设 theme 时 sonner 固定浅色，暗色模式下卡片会是白底）。
function ThemedToaster() {
  const theme = useUIStore((state) => state.theme);
  const Toaster = useDeferredToaster();

  // Toaster 的订阅 effect 先于本 effect 跑（子先于父），此时补发积压通知才不会再丢
  useEffect(() => {
    if (Toaster) markToasterReady();
  }, [Toaster]);

  if (!Toaster) return null;
  return (
    <Toaster
      theme={theme}
      richColors
      position="top-right"
      closeButton
      offset={{
        top: 'calc(16px + env(safe-area-inset-top, 0px))',
        right: '16px',
        bottom: '16px',
        left: '16px',
      }}
      mobileOffset={{
        top: 'calc(12px + env(safe-area-inset-top, 0px))',
        right: '12px',
        bottom: '12px',
        left: '12px',
      }}
      toastOptions={{
        duration: 6000,
      }}
    />
  );
}

// Root layout: 跨 node 常驻的外壳（sidebar + 内容区）。
// 外壳挂在 entry（self）运行时下**永不重挂**：切 node 只换页面区的运行时（见 MainInset），
// 侧边栏保持挂载，只有高亮跟着路由变。
function RootLayout() {
  // 把选中等宽字体派生到 --font-mono（全应用统一）并按需懒加载 woff2
  useAppMonoFont();
  const { apiClient } = useRuntime();
  const queryClient = useQueryClient();
  const shortcutsScope = useMemo(() => ({ apiClient, queryClient }), [apiClient, queryClient]);
  // 桌面端展开/折叠受控于持久化的 ui store，刷新后保留，且 setSidebarCollapsed 能真正开合侧栏
  // （UI 偏好是宿主级的，所有 node 共用一份，读 entry 运行时的即可）
  const sidebarCollapsed = useUIStore((state) => state.sidebarCollapsed);
  const setSidebarCollapsed = useUIStore((state) => state.setSidebarCollapsed);
  return (
    <TerminalShortcutsScopeContext.Provider value={shortcutsScope}>
      <SidebarProvider open={!sidebarCollapsed} onOpenChange={(open) => setSidebarCollapsed(!open)}>
        <StatusBarSync />
        <StandaloneLanding />
        <FlowBridges />
        <MeshNodesResident />
        <RelayMetaKeyResident />
        <NodeRuntimeScope nodeId={SELF_NODE_ID}>
          <AppSidebar />
          <EntryNotifyToastsInit />
          <SelfNodeEventsInit />
        </NodeRuntimeScope>
        <MainInset />
        <SidePanelHost />
        {/* 「登录命令」对话框的唯一宿主：侧栏按钮与设置页入口共用，对话框本体懒加载。 */}
        <LoginCodeDialogHost />
      </SidebarProvider>
      <RouteConnectionIndicator />
    </TerminalShortcutsScopeContext.Provider>
  );
}

// 连接指示器跟着**路由 node** 走，但必须留在 SidebarInset 外面：键盘避让会给 SidebarInset
// 加 transform，那会让 fixed 定位的指示器改以它为包含块，跑到屏幕里侧去。
// 只注入 runtime，不带 QueryClient / GlobalDeviceProvider——指示器只读 tmux 连接状态。
function RouteConnectionIndicator() {
  const runtime = useNodeRuntime(useRouteNodeId(), appNodeRuntimes);
  return (
    <RuntimeProvider runtime={runtime}>
      <ConnectionIndicator />
    </RuntimeProvider>
  );
}

// 浏览远端 node 时，页面区的事件订阅跟着路由 node 走，但入口自身的两条订阅仍要在场：
// 设置失效（设备分组布局等 self 数据固定打 self 的 QueryClient，否则会拿陈旧布局覆盖新布局），
// 以及 WATCH_EVENT（入口机上的监控触发不该因为正在看别的 node 就不弹）。
// 后者顺带保证入口的 WS 常连——其它节点转发来的通知正是经这条连接广播回浏览器的。
// 路由就是 self 时页面区已经订阅了，这里不再重复；`/n/<entry 自身 id>/...` 是 self 的别名，
// `useRouteNodeId()` 已经把它折回 `self`，两处不会各订阅一遍。
function SelfNodeEventsInit() {
  const routeNodeId = useRouteNodeId();
  if (routeNodeId === SELF_NODE_ID) return null;
  return (
    <>
      <WatchEventsInit />
      <SettingsEventsInit />
    </>
  );
}

// 路由 node 就绪后才做的接线：事件订阅会开该 node 的 WS，
// 都必须等懒登录门闸放行（`NodeRouteGate` 内部），否则进未登录的 node 会整片 401。
function NodeSessionInit() {
  return (
    <>
      <WatchEventsInit />
      <SettingsEventsInit />
    </>
  );
}

// SidebarInset（<main>）+ 手机虚拟键盘避让（issue #27）。必须在 SidebarProvider 内部
// 才能读取 openMobile：移动端侧边栏 Sheet 打开时终端不可见，此时禁用避让可防止 portal
// 焦点切换导致的 viewport 事件竞态、transform 卡在非零值。
// 避让策略由用户在「键盘行为」设置中选择（keyboardBehaviorMode）：
//   transform=整页上移（页面平移 lift / 光标对齐 follow），不参与布局、不触发终端
//     ResizeObserver；strategy 为 none 时必须移除 transform，否则非 none transform 会成为
//     fixed 后代的 containing block，破坏 iOS editor dock 定位。
//   height=终端缩放（resize），主动收缩可用高度触发终端 ResizeObserver → tmux resize。
function MainInset() {
  const { openMobile } = useSidebar();
  const mode = useUIStore((state) => state.keyboardBehaviorMode);
  const avoidance = useKeyboardAvoidance(openMobile, mode);

  const active = avoidance.strategy !== 'none';
  const style: CSSProperties | undefined =
    avoidance.strategy === 'transform'
      ? {
          transform: `translateY(-${avoidance.offset}px)`,
          // 光标对齐逐帧跟随光标，去掉过渡以即时响应输入；其余模式用平滑过渡
          transition: mode === 'follow' ? undefined : 'transform 0.12s ease-out',
        }
      : avoidance.strategy === 'height'
        ? { height: `${avoidance.height}px`, transition: 'height 0.12s ease-out' }
        : undefined;

  return (
    <SidebarInset className="h-dvh overflow-hidden md:h-[calc(100dvh-1rem)]" style={style}>
      <MasterKeyNotice className="mx-2 mt-2 md:mx-4" />
      {/* 页面区才按路由 node 换运行时：换 runtime 实例会重挂整棵子树，外壳必须留在外面 */}
      <NodeRuntimeBoundary>
        <NodeRouteGate>
          <NodeSessionInit />
          <Outlet />
        </NodeRouteGate>
      </NodeRuntimeBoundary>
      <div
        style={{
          height: active ? 0 : 'var(--vibeterm-safe-area-bottom)',
          transition: 'height 0.12s ease-out',
        }}
      />
    </SidebarInset>
  );
}

// 页面路由在 `self`（旧路由）与 `/n/:nodeId` 两处各挂一份；路由对象不可共享，逐次新建。
// 两份都是**同一棵** RootLayout 路由的子级：外壳的元素身份必须跨 node 保持不变，
// 分成两棵顶层路由的话 React Router 会在切换分支时把外壳整个卸载重建（侧边栏闪烁）。
function pageRoutes() {
  return [
    {
      index: true,
      element: <PageWrapper moduleLoader={devicesPageModule} />,
    },
    {
      path: 'devices',
      element: <PageWrapper moduleLoader={devicesPageModule} />,
    },
    // 终端页不做内容入场动画：入场 transform 会成为 xterm 里 fixed 后代的 containing
    // block，且会扰动终端首帧的几何测量。
    {
      path: 'devices/:deviceId',
      element: <PageWrapper moduleLoader={devicePageModule} animateContent={false} />,
    },
    {
      path: 'devices/:deviceId/windows/:windowId/panes/:paneId',
      element: <PageWrapper moduleLoader={devicePageModule} animateContent={false} />,
    },
    {
      path: 'settings',
      element: <PageWrapper moduleLoader={settingsPageModule} />,
    },
    {
      path: 'file/:ref',
      element: <PageWrapper moduleLoader={filePageModule} />,
    },
  ];
}

// 路由配置 - Data 模式：/n/:nodeId/... 为显式 node，旧路由等价于 self（不做重定向）
// 顶层套一个无路径的父路由，只为把 errorElement 挂上去：子路由继承它，
// 任何抛到路由层的错误都落到自家的友好错误页，而不是 React Router 的开发者页面。
const router = createBrowserRouter([
  {
    errorElement: <RouteErrorElement />,
    children: [
      {
        path: '/login',
        element: <PageWrapper moduleLoader={loginPageModule} withSidebar={false} />,
      },
      // 被分享页同样挂在 RootLayout 之外：没有侧栏、没有 mesh 轮询、没有设备列表。
      { path: SHARE_ROUTE_PATH, element: <ShareRouteElement /> },
      { path: NODE_SHARE_ROUTE_PATH, element: <ShareRouteElement /> },
      // 独立的 /nodes、/account/security 两页已并入设置页与右侧滑出面板；老书签重定向过去，
      // 不要变成 404。
      { path: '/nodes', element: <Navigate to="/settings?tab=nodes" replace /> },
      { path: '/account/security', element: <Navigate to="/settings?panel=security" replace /> },
      // 文件管理器是跨节点共享的一个工作区（标签页各自带节点），只挂在入口节点下；
      // 带节点前缀的写法在进节点登录门闸之前就折回去。
      { path: '/n/:nodeId/explorer', element: <Navigate to={EXPLORER_ROUTE} replace /> },
      {
        path: '/',
        Component: RootLayout,
        children: [
          ...pageRoutes(),
          // 自带标签页与分栏，目录切换有自己的方向入场，不叠加整页入场动画。
          {
            path: 'explorer',
            element: <PageWrapper moduleLoader={explorerPageModule} animateContent={false} />,
          },
          { path: 'n/:nodeId', children: pageRoutes() },
        ],
      },
    ],
  },
]);

// 退出 mesh / 常规改密后重新登录这两段窗口里的自身 401 都是预期内的，
// 跳 /login 会把还在进行的编排一起卸载掉（见 `createLoginRedirect`）。
//
// 被分享页更进一步：访客手上只有分享凭证，任何常规 `/api/*` 的 401 都是**预期内**的，
// 把他踢去登录页只会给出一个他永远登不进去的表单，还会拆掉正在看的终端。
// 缓存壳可能挡住服务端的导航门（Access 302 / 403 拒绝页）：盯住启动期第一个 /api 403，
// 认出访问门就注销 SW 并刷新一次，让服务端自己的页面出来。未被 SW 控制时是空操作。
installAccessGateGuards(browserAccessGateDeps(addResponseHook));

installSessionInterceptor({
  navigate: createLoginRedirect({
    navigate: (to) => {
      if (isSharePathname(window.location.pathname)) return;
      void router.navigate(to);
    },
    authTransitionActive: isAuthTransitionActive,
    // 会话替换期间被压住的那一跳最终不跳时，把 entry 那条 WS 重新拉起来：
    // 触发它的 401 / 4401 可能已经把连接拆了，而会话其实一直有效。
    onSessionKept: () => appNodeRuntimes.get(SELF_NODE_ID).connection.client.reconnect(),
  }),
});

// 宿主根：entry（self）运行时常驻，供路由之外的外壳组件（Toaster 等）消费。
function AppRoot() {
  const selfRuntime = useNodeRuntime(SELF_NODE_ID, appNodeRuntimes);
  return (
    <RuntimeProvider runtime={selfRuntime}>
      <QueryClientProvider client={nodeQueryClient(SELF_NODE_ID)}>
        <ThemePresetSync />
        <RouterProvider router={router} />
        <ThemedToaster />
      </QueryClientProvider>
    </RuntimeProvider>
  );
}

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('Root element not found');
}

// 当前语言的 core 语言包按需异步加载，渲染前 await 以避免首屏出现未翻译的 key。
// 弱网下即便 locale chunk 加载失败也必须渲染（catch 兜底），否则整页空白比未翻译更糟。
void i18nReady
  .catch(() => undefined)
  .then(() => {
    createRoot(rootElement).render(
      <StrictMode>
        <AppRoot />
      </StrictMode>
    );
    // 应用壳 SW 排进空闲：安装期要下约 10 MB，绝不能和首屏抢带宽；
    // 非 production 反过来注销同源已有的 SW，免得旧壳把 vite dev 页面拦成过期版本。
    scheduleIdle(() => setupServiceWorker());

    // 其余后台预热（rest 语言包 + 侧栏两个顶层页的 chunk + 终端字体，合计 ≈ 1.2 MB）
    // 受冷启动预算约束：弱网 / 省流量一律不预热，终端路由推到首个终端内容绘制之后。
    // 见 @/lib/chunk-preload 的 startupPreloadGate。
    // /mesh/ws 也排在首个终端绘制之后（mesh-events 自带 3 s 兜底）。
    void whenFirstTerminalScreenPainted().then(notifyFirstTerminalPaint);
    const gate = startupPreloadGate({
      pathname: window.location.pathname,
      connection: readNetworkInformation(),
      whenFirstTerminalPaint: whenFirstTerminalScreenPainted,
    });
    void gate?.then(() => {
      // 懒面板（连接设备、安全面板、终端设置、watch 对话框）不经路由 loader，
      // 只能靠这次预取；懒路由自己会在 loader 里 await 同一个 promise。
      scheduleIdle(() => void ensureI18nRest());
      // 侧栏两个顶层入口的 chunk 逐个拉下来：点过去时只剩数据请求那一段。
      startIdleChunkPreload(IDLE_PRELOAD_PAGE_MODULES);
      // 终端字体的首屏子集很小，但完整 Nerd 图标仍有 2.3 MB，同样归预算管。
      // 预热模块会带上 ghostty wasm 封装，按需加载，不进首屏
      scheduleIdle(() => {
        void import('@/lib/fonts/warm-terminal-fonts')
          .then(({ warmTerminalFonts }) =>
            warmTerminalFonts(appNodeRuntimes.get(SELF_NODE_ID).runtime.stores.ui.getState())
          )
          .catch(() => undefined);
      });
    });
  });
