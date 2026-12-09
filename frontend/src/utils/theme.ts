export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'theme';
export const THEME_CHANGE_EVENT = 'trader-theme-changed';

export function getStoredThemePreference(): ThemePreference {
  if (typeof localStorage === 'undefined') return 'dark';
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored === 'light' || stored === 'dark' || stored === 'system') {
    return stored;
  }
  return 'dark';
}

export function resolveTheme(pref?: ThemePreference | string | null): ResolvedTheme {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  if (
    pref === 'system' &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function applyThemePreference(
  pref: ThemePreference,
  persist = true,
): ResolvedTheme {
  const resolved = resolveTheme(pref);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.setAttribute('data-theme', resolved);
    root.classList.toggle('dark', resolved === 'dark');
  }
  if (persist && typeof localStorage !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, pref);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(THEME_CHANGE_EVENT, { detail: { preference: pref, resolved } }),
    );
  }
  return resolved;
}

export function toggleResolvedTheme(): ResolvedTheme {
  const current =
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-theme') === 'light'
      ? 'light'
      : 'dark';
  const next: ResolvedTheme = current === 'dark' ? 'light' : 'dark';
  return applyThemePreference(next, true);
}

let listenerAttached = false;

export function initTheme(): ResolvedTheme {
  const pref = getStoredThemePreference();
  const resolved = applyThemePreference(pref, false);

  if (
    !listenerAttached &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    listenerAttached = true;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (getStoredThemePreference() === 'system') {
        applyThemePreference('system', false);
      }
    };
    mq.addEventListener?.('change', onSystemChange);
  }

  return resolved;
}
