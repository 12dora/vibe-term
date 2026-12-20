export interface SignalAbort {
  signal: AbortSignal;
  dispose: () => void;
}

export function installSignalAbort(): SignalAbort {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  process.on('SIGINT', onAbort);
  process.on('SIGTERM', onAbort);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGINT', onAbort);
      process.off('SIGTERM', onAbort);
    },
  };
}
