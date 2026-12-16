import { useState, useEffect } from 'react';
import { useI18n } from '../../i18n';
import { UiIcon, type UiIconName } from '../awesome-ui/UiIcon';
import {
  getStoredThemePreference,
  resolveTheme,
  applyThemePreference,
  toggleResolvedTheme,
  THEME_CHANGE_EVENT,
  type ThemePreference,
  type ResolvedTheme,
} from '../../utils/theme';
import styles from './ThemeToggle.module.css';

export interface ThemeToggleProps {
  variant?: 'compact' | 'segmented';
  onPreferenceChange?: (pref: ThemePreference) => void;
  className?: string;
}

/** Theme switcher supporting both compact header icon & 3-state Light/Dark/System segmented bar. */
export function ThemeToggle({
  variant = 'compact',
  onPreferenceChange,
  className = '',
}: ThemeToggleProps) {
  const { t } = useI18n();
  const [preference, setPreference] = useState<ThemePreference>(() => getStoredThemePreference());
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    resolveTheme(getStoredThemePreference()),
  );

  useEffect(() => {
    const sync = () => {
      const pref = getStoredThemePreference();
      setPreference(pref);
      setResolved(resolveTheme(pref));
    };
    window.addEventListener(THEME_CHANGE_EVENT, sync);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync);
  }, []);

  if (variant === 'segmented') {
    const options: { id: ThemePreference; label: string; icon: UiIconName }[] = [
      { id: 'light', label: t.settings?.display?.light || 'Light', icon: 'sun' },
      { id: 'dark', label: t.settings?.display?.dark || 'Dark', icon: 'moon' },
      { id: 'system', label: t.settings?.display?.system || 'System', icon: 'monitor' },
    ];

    const selectPref = (next: ThemePreference) => {
      setPreference(next);
      setResolved(applyThemePreference(next, true));
      onPreferenceChange?.(next);
    };

    return (
      <div className={`${styles.segmented} ${className}`} role="group" aria-label="Theme preference">
        {options.map((opt) => {
          const active = preference === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => selectPref(opt.id)}
              aria-pressed={active}
              className={`${styles.segmentedBtn} ${active ? styles.segmentedBtnActive : ''}`}
            >
              <UiIcon name={opt.icon} size={13} />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    );
  }

  const handleToggle = () => {
    const next = toggleResolvedTheme();
    setPreference(next);
    setResolved(next);
    onPreferenceChange?.(next);
  };

  return (
    <button
      type="button"
      className={`${styles.toggle} ${className}`}
      onClick={handleToggle}
      aria-label={resolved === 'light' ? t.theme.switchToDark : t.theme.switchToLight}
      title={resolved === 'light' ? t.theme.switchToDark : t.theme.switchToLight}
    >
      <UiIcon name={resolved === 'light' ? 'moon' : 'sun'} size={15} />
    </button>
  );
}
