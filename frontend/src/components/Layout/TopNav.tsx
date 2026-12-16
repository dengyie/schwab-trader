import { NavLink } from 'react-router-dom';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import { LiquidGlass } from '../awesome-ui/LiquidGlass';
import { UiIcon } from '../awesome-ui/UiIcon';
import { Icon } from '../Icon';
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
          <UiIcon name="layers" size={14} />
          <span>{t.nav?.overview || t.wallet?.overview || 'Overview'}</span>
        </NavLink>
        <NavLink
          to="/trade"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          <UiIcon name="zap" size={14} />
          <span>{t.nav?.trade || 'Trade'}</span>
        </NavLink>
        <NavLink
          to="/markets"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          <UiIcon name="globe" size={14} />
          <span>{t.nav?.markets || 'Markets'}</span>
        </NavLink>
        <NavLink
          to="/wallet"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          <Icon name="wallet" size="xs" />
          <span>{t.nav?.wallet || 'Wallet'}</span>
        </NavLink>
        <NavLink
          to="/orders"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          <UiIcon name="clock" size={14} />
          <span>{t.nav?.orders || 'Orders'}</span>
        </NavLink>
        <NavLink
          to="/ai"
          className={({ isActive }) => `${styles.navLink} ${isActive ? styles.active : ''}`}
        >
          <span className="inline-flex items-center gap-1.5">
            <UiIcon name="cpu" size={14} />
            <span>{t.nav?.aiControl || 'AI Control'}</span>
            {(isKill || pendingCount > 0) && (
              <span className={`${styles.aiBadge} ${isKill ? styles.aiBadgeKill : styles.aiBadgePending}`}>
                {isKill ? '!' : pendingCount}
              </span>
            )}
          </span>
        </NavLink>
      </nav>
    </LiquidGlass>
  );
}





