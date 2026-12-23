import { useUIStore } from '@vibeterm/stores/react';
import { markToasterReady } from '@vibeterm/ui/toast';
import { type ComponentType, useEffect, useState } from 'react';
import type { ToasterProps } from 'sonner';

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
export function ThemedToaster() {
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
