import { useState, useEffect } from 'react';
import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import {
  getStoredThemePreference,
  resolveTheme,
  toggleResolvedTheme,
  THEME_CHANGE_EVENT,
  type ResolvedTheme,
} from '../../utils/theme';
import styles from './ThemeToggle.module.css';

export function ThemeToggle() {
  const { t } = useI18n();
  const [theme, setTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(getStoredThemePreference()),
  );

  useEffect(() => {
    const sync = () => setTheme(resolveTheme(getStoredThemePreference()));
    window.addEventListener(THEME_CHANGE_EVENT, sync);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync);
  }, []);

  const toggleTheme = () => setTheme(toggleResolvedTheme());

  return (
    <button
      className={styles.toggle}
      onClick={toggleTheme}
      aria-label={theme === 'light' ? t.theme.switchToDark : t.theme.switchToLight}
    >
      {theme === 'light' ? <Icon name="moon" size="sm" /> : <Icon name="sun" size="sm" />}
    </button>
  );
}

