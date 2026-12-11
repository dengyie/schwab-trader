import { NavLink } from 'react-router-dom';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import { LiquidGlass } from '../awesome-ui/LiquidGlass';
import styles from './TopNav.module.css';

export function TopNav() {
  const { t } = useI18n();
  const aiStatus = useAiControlStore((s) => s.status);
  const pendingCount = aiStatus?.pending_proposals ?? 0;
  const isKill = Boolean(aiStatus?.kill_switch_active);

  return (
    <LiquidGlass
      variant="capsule"
      intensity="light"
      interactive
      glareOpacity={0.22}
      className="!px-1.5 !py-1 !rounded-full"
    >
      <nav className={styles.nav}>
        <NavLink
          to="/overview"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          {t.nav?.overview || t.wallet?.overview || 'Overview'}
        </NavLink>
        <NavLink
          to="/trade"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          {t.nav?.trade || 'Trade'}
        </NavLink>
        <NavLink
          to="/markets"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          {t.nav?.markets || 'Markets'}
        </NavLink>
        <NavLink
          to="/wallet"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          {t.nav?.wallet || 'Wallet'}
        </NavLink>
        <NavLink
          to="/orders"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          {t.nav?.orders || 'Orders'}
        </NavLink>
        <NavLink
          to="/ai"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          <span className="inline-flex items-center gap-1.5">
            {t.nav?.aiControl || 'AI Control'}
            {(isKill || pendingCount > 0) && (
              <span
                style={{
                  minWidth: 16,
                  height: 16,
                  padding: '0 4px',
                  borderRadius: 9999,
                  background: isKill ? '#dc2626' : '#f59e0b',
                  color: '#fff',
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {isKill ? '!' : pendingCount}
              </span>
            )}
          </span>
        </NavLink>
      </nav>
    </LiquidGlass>
  );
}





