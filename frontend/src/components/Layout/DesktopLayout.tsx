import { useState } from 'react';
import { Outlet, Link, useLocation } from 'react-router-dom';
import { DataConfidenceBar } from '../DataConfidenceBar';
import { ThemeToggle } from '../ThemeToggle';
import { LanguageToggle } from '../LanguageToggle';
import { ToastContainer } from '../Toast';
import { ShortcutsHelp } from '../ShortcutsHelp';
import { SoundToggle } from '../SoundToggle';
import { GlobalCommandPalette } from '../GlobalCommandPalette';
import { UiIcon } from '../awesome-ui/UiIcon';
import { TopNav, AssetSnapshot, AccountMenu } from './index';
import { Icon } from '../Icon';
import { useI18n } from '../../i18n';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import { useAuthStore } from '../../store/authStore';
import styles from './DesktopLayout.module.css';

export function DesktopLayout() {
  const { t, locale } = useI18n();
  const location = useLocation();
  const { isAuthenticated } = useAuthStore();
  const [cmdOpen, setCmdOpen] = useState(false);

  const showDataConfidenceBar = (location.pathname === '/trade' || location.pathname === '/') && isAuthenticated;

  // Keyboard shortcuts
  useKeyboardShortcuts([
    {
      key: 't',
      action: () => {
        const root = document.documentElement;
        const currentTheme = root.getAttribute('data-theme');
        const nextTheme = currentTheme === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', nextTheme);
        root.classList.toggle('dark', nextTheme === 'dark');
        localStorage.setItem('theme', nextTheme);
      },
      description: 'Toggle theme',
    },
  ]);

  return (
    <div className="app-container">
      {/* Data Confidence Bar */}
      {showDataConfidenceBar && <DataConfidenceBar />}

      {/* Header */}
      <header className="app-header">
        <Link to="/overview" className={styles.logo} style={{ textDecoration: 'none' }}>
          <div className={styles.logoIcon}>
            <Icon name="trending-up" size="lg" strokeWidth={2.5} />
          </div>
          <span className={styles.title}>{t.header.title}</span>
        </Link>

        {/* Liquid Glass Capsule Navigation */}
        <TopNav />

        <div className={styles.actions}>
          <button
            type="button"
            onClick={() => setCmdOpen(true)}
            className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--bg-secondary)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent)] transition-colors text-xs"
            title="Command Palette (⌘K / Ctrl+K)"
            aria-label="Open command palette"
          >
            <UiIcon name="search" size={13} />
            <span className="hidden xl:inline">{locale === 'zh-CN' ? '快速搜索' : 'Search'}</span>
            <kbd className="font-mono text-[10px] px-1 py-0.5 rounded bg-[var(--bg-tertiary)] text-[var(--text-tertiary)]">⌘K</kbd>
          </button>
          <AssetSnapshot />
          <Link 
            to="/settings" 
            className={styles.settingsBtn}
            title={t.settings?.title || 'Settings'}
          >
            <UiIcon name="sliders" size={16} />
          </Link>
          <ShortcutsHelp />
          <SoundToggle />
          <LanguageToggle />
          <ThemeToggle />
          
          {isAuthenticated && (
            <div className={styles.accountWrapper}>
              <AccountMenu />
            </div>
          )}
        </div>
      </header>

      {/* Main Content - Routes */}
      <main className={styles.main}>
        <Outlet />
      </main>

      {/* Footer */}
      <footer className={styles.footer}>
      </footer>

      {/* Toast Container */}
      <ToastContainer />

      {/* Global Command Palette (⌘K / Ctrl+K) */}
      <GlobalCommandPalette isOpen={cmdOpen} onOpenChange={setCmdOpen} />
    </div>
  );
}

