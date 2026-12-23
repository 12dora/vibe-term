import { Brand } from '@/components/brand';
import { useRouteNodeId } from '@/node/node-runtime-boundary';
import { nodeQueryClient } from '@/node/node-runtimes';
import { settingsPageModule } from '@/page-modules';
import { prefetchSettingsLanding } from '@/pages/settings/data-prefetch';
import { useOptionalRuntime, useSiteStore } from '@vibeterm/stores/react';
import { cn } from '@vibeterm/ui';
import { Button, buttonVariants } from '@vibeterm/ui/button';
import { IconTooltip } from '@vibeterm/ui/icon-tooltip';
import { useSidebar } from '@vibeterm/ui/sidebar';
import { Settings, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink } from './nav-link';
import { SIDEBAR_ACTION_CLASS, ThemeMenu } from './theme-menu';

export function SidebarTitle() {
  const { t } = useTranslation();
  const { isMobile, setOpenMobile } = useSidebar();
  const routeNodeId = useRouteNodeId();
  const runtime = useOptionalRuntime();
  const prefetchedTabs = useRef(new Set<string>());

  // Fetch settings on mount if not loaded
  const fetchSettings = useSiteStore((state) => state.fetchSettings);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const warmSettings = () => {
    if (!runtime) return;
    prefetchSettingsLanding(
      nodeQueryClient(routeNodeId),
      runtime.apiClient,
      prefetchedTabs.current,
      routeNodeId
    );
  };

  return (
    <div className="flex items-center gap-1 px-2">
      {isMobile && (
        <IconTooltip label={t('nav.closeSidebar')} className="ml-[-8px]">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="mobile-sidebar-close"
            onClick={() => setOpenMobile(false)}
            className={SIDEBAR_ACTION_CLASS}
            aria-label={t('nav.closeSidebar')}
          >
            <X className="h-4 w-4" />
          </Button>
        </IconTooltip>
      )}
      <Brand linkTo="/" linkComponent={NavLink} className="flex-1" />
      <div className="flex shrink-0 items-center gap-0.5 mr-[-8px]">
        <ThemeMenu />
        <IconTooltip label={t('sidebar.settings')}>
          <NavLink
            to="/settings"
            preload={settingsPageModule}
            onPointerEnter={warmSettings}
            onTouchStart={warmSettings}
            className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), SIDEBAR_ACTION_CLASS)}
            data-testid="sidebar-settings"
            aria-label={t('sidebar.settings')}
          >
            <Settings className="h-4 w-4" />
          </NavLink>
        </IconTooltip>
      </div>
    </div>
  );
}
