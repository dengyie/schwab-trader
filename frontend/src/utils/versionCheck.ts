import { useCallback, useEffect, useRef, useState } from 'react';

export interface AppVersionManifest {
  buildId: string;
  commit?: string;
  builtAt?: string;
}

export const WS_RECONNECTED_EVENT = 'app:ws-reconnected';

const DEFAULT_POLL_INTERVAL_MS = 300_000;
const DEFAULT_MIN_CHECK_INTERVAL_MS = 15_000;
const INITIAL_CHECK_DELAY_MS = 3_000;

export function getCurrentBuildId(): string {
  try {
    return typeof __APP_BUILD_ID__ === 'string' ? __APP_BUILD_ID__ : '';
  } catch {
    return '';
  }
}

export function getCurrentCommit(): string {
  try {
    return typeof __APP_COMMIT__ === 'string' ? __APP_COMMIT__ : '';
  } catch {
    return '';
  }
}

/**
 * Pure check comparing the running client's buildId against remote manifest.json.
 * Returns false in local dev/test builds or when remote manifest lacks a buildId.
 */
export function isNewerManifestAvailable(
  currentBuildId: string,
  remote: AppVersionManifest | null | undefined,
): boolean {
  if (!currentBuildId || currentBuildId === 'dev' || currentBuildId === 'test-build') {
    return false;
  }
  const remoteId = typeof remote?.buildId === 'string' ? remote.buildId.trim() : '';
  if (!remoteId) return false;
  return remoteId !== currentBuildId;
}

export async function fetchRemoteVersionManifest(
  fetchImpl: typeof fetch = fetch,
  url = '/version.json',
): Promise<AppVersionManifest | null> {
  try {
    const res = await fetchImpl(url, {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache' },
    });
    if (!res.ok) return null;
    const ct = res.headers?.get?.('content-type') || '';
    if (ct && !ct.toLowerCase().includes('json')) {
      return null;
    }
    const data = (await res.json()) as Partial<AppVersionManifest> | null;
    if (!data || typeof data.buildId !== 'string' || !data.buildId.trim()) {
      return null;
    }
    return {
      buildId: data.buildId.trim(),
      commit: typeof data.commit === 'string' ? data.commit.trim() : undefined,
      builtAt: typeof data.builtAt === 'string' ? data.builtAt.trim() : undefined,
    };
  } catch {
    return null;
  }
}

export interface UseVersionCheckOptions {
  enabled?: boolean;
  pollIntervalMs?: number;
  minIntervalMs?: number;
  versionUrl?: string;
}

export interface VersionCheckState {
  hasUpdate: boolean;
  availableVersion: AppVersionManifest | null;
  preloadFailed: boolean;
  checkNow: (force?: boolean) => Promise<void>;
  dismiss: () => void;
  reloadToUpdate: () => void;
}

/**
 * Monitors deployed SPA version drift via:
 * 1) lightweight `/version.json` checks (boot, visibility/focus, WS reconnect, 5m idle)
 * 2) Vite native `vite:preloadError` fallback when lazy chunks rotate mid-session
 */
export function useVersionCheck(options: UseVersionCheckOptions = {}): VersionCheckState {
  const currentBuildId = getCurrentBuildId();
  const isProdRuntime =
    typeof import.meta !== 'undefined' &&
    Boolean((import.meta as unknown as { env?: { PROD?: boolean } }).env?.PROD);

  const enabled =
    options.enabled ??
    (isProdRuntime && Boolean(currentBuildId) && currentBuildId !== 'dev' && currentBuildId !== 'test-build');
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_CHECK_INTERVAL_MS;
  const versionUrl = options.versionUrl ?? '/version.json';

  const [availableVersion, setAvailableVersion] = useState<AppVersionManifest | null>(null);
  const [preloadFailed, setPreloadFailed] = useState(false);
  const [dismissedBuildId, setDismissedBuildId] = useState<string | null>(null);

  const lastCheckedAtRef = useRef(0);
  const inFlightRef = useRef<Promise<void> | null>(null);

  const checkNow = useCallback(
    async (force = false) => {
      if (!enabled) return;
      const now = Date.now();
      if (!force && now - lastCheckedAtRef.current < minIntervalMs) {
        return;
      }
      if (inFlightRef.current) {
        await inFlightRef.current;
        return;
      }

      lastCheckedAtRef.current = now;
      const task = (async () => {
        const remote = await fetchRemoteVersionManifest(fetch, versionUrl);
        if (remote && isNewerManifestAvailable(currentBuildId, remote)) {
          setAvailableVersion((prev) => (prev?.buildId === remote.buildId ? prev : remote));
        }
      })().finally(() => {
        inFlightRef.current = null;
      });

      inFlightRef.current = task;
      await task;
    },
    [enabled, minIntervalMs, versionUrl, currentBuildId],
  );

  useEffect(() => {
    if (!enabled) return;

    const initialTimer = window.setTimeout(() => {
      void checkNow(true);
    }, INITIAL_CHECK_DELAY_MS);

    const onVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void checkNow(false);
    };

    const onWsReconnected = () => {
      void checkNow(true);
    };

    const onPreloadError = (event: Event) => {
      event.preventDefault?.();
      setPreloadFailed(true);
      setDismissedBuildId(null);
      void checkNow(true);
    };

    const pollTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void checkNow(false);
    }, pollIntervalMs);

    document.addEventListener('visibilitychange', onVisibilityOrFocus);
    window.addEventListener('focus', onVisibilityOrFocus);
    window.addEventListener(WS_RECONNECTED_EVENT, onWsReconnected);
    window.addEventListener('vite:preloadError', onPreloadError);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      window.removeEventListener('focus', onVisibilityOrFocus);
      window.removeEventListener(WS_RECONNECTED_EVENT, onWsReconnected);
      window.removeEventListener('vite:preloadError', onPreloadError);
    };
  }, [enabled, pollIntervalMs, checkNow]);

  const dismiss = useCallback(() => {
    setPreloadFailed(false);
    if (availableVersion?.buildId) {
      setDismissedBuildId(availableVersion.buildId);
    } else {
      setDismissedBuildId('__preload__');
    }
  }, [availableVersion]);

  const reloadToUpdate = useCallback(() => {
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  }, []);

  const updateMatched = Boolean(availableVersion && availableVersion.buildId !== dismissedBuildId);
  const hasUpdate = preloadFailed || updateMatched;

  return {
    hasUpdate,
    availableVersion,
    preloadFailed,
    checkNow,
    dismiss,
    reloadToUpdate,
  };
}
