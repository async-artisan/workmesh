import { useCallback, useLayoutEffect, useRef } from 'react';

const POLL_INTERVAL_MS = 60_000;

export function useNotificationPoll(
  userId: string | undefined,
  load: (signal: AbortSignal, force: boolean) => Promise<void>,
) {
  const refresh = useRef<(force?: boolean) => void>();

  // Cancel the previous account's request before rendering the new account.
  useLayoutEffect(() => {
    if (!userId) return;
    let timer: number | undefined;
    let active: AbortController | undefined;

    function run(force = false) {
      if (document.hidden || active) return;
      window.clearTimeout(timer);
      const controller = new AbortController();
      active = controller;
      void load(controller.signal, force).finally(() => {
        active = undefined;
        if (!controller.signal.aborted && !document.hidden) {
          timer = window.setTimeout(run, POLL_INTERVAL_MS);
        }
      });
    }

    function onVisibilityChange() {
      if (document.hidden) window.clearTimeout(timer);
      else run();
    }

    refresh.current = run;
    document.addEventListener('visibilitychange', onVisibilityChange);
    run();
    return () => {
      refresh.current = undefined;
      window.clearTimeout(timer);
      active?.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [userId, load]);

  return useCallback((force = false) => refresh.current?.(force), []);
}
