export interface PageVisibility {
  hidden: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

/** 取不到 document（SSR / 单测）时一律按「可见」处理。 */
export function browserVisibility(): PageVisibility {
  return {
    hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    subscribe: (listener) => {
      if (typeof document === 'undefined') return () => undefined;
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
  };
}
