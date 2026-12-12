import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { UiIcon } from '../awesome-ui/UiIcon';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import styles from './AiControl.module.css';

export function AiGlobalAlertBar() {
  const { t } = useI18n();
  const location = useLocation();
  const status = useAiControlStore((s) => s.status);
  const toggleKillSwitch = useAiControlStore((s) => s.toggleKillSwitch);
  const isActionLoading = useAiControlStore((s) => s.isActionLoading);
  const [confirmRelease, setConfirmRelease] = useState(false);

  const isKill = Boolean(status?.kill_switch_active);

  useEffect(() => {
    if (!isKill) setConfirmRelease(false);
  }, [isKill]);

  if (!status) return null;

  const isCircuitAlert = status.circuit_state !== 'CLOSED';
  const pendingCount = status.pending_proposals;

  if (!isKill && !isCircuitAlert && pendingCount <= 0) {
    return null;
  }

  // On /ai itself, show the compact bar only if Kill Switch is active
  if (location.pathname === '/ai' && !isKill) {
    return null;
  }

  const isDanger = isKill || status.circuit_state === 'OPEN';

  return (
    <div
      className={`${styles.alertBar} ${isDanger ? styles.alertBarDanger : styles.alertBarWarning}`}
      role="status"
      aria-live="polite"
    >
      <div className={styles.alertBarLeft}>
        <UiIcon name={isDanger ? 'lock' : 'alert-triangle'} size={15} />
        <span className={styles.alertBarText}>
          {isKill
            ? `${t.aiControl.killSwitchBanner}${status.kill_switch_reason ? ` — ${status.kill_switch_reason}` : ''}`
            : isCircuitAlert
              ? `${t.aiControl.circuitState}: ${status.circuit_state}${status.circuit_reason ? ` (${status.circuit_reason})` : ''}`
              : t.aiControl.pendingBanner.replace('{count}', String(pendingCount))}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2 shrink-0">
        {isKill &&
          (confirmRelease ? (
            <>
              <button
                type="button"
                disabled={isActionLoading}
                title={t.aiControl.releaseConfirm}
                onClick={() => {
                  setConfirmRelease(false);
                  void toggleKillSwitch({ active: false });
                }}
                className={styles.killBtnRelease}
              >
                {t.common.confirm}
              </button>
              <button
                type="button"
                disabled={isActionLoading}
                onClick={() => setConfirmRelease(false)}
                className={styles.alertBarAction}
              >
                {t.common.cancel}
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={isActionLoading}
              onClick={() => setConfirmRelease(true)}
              className={styles.alertBarAction}
            >
              {t.aiControl.killSwitchRelease}
            </button>
          ))}
        {location.pathname !== '/ai' && (
          <Link to="/ai" className={styles.alertBarAction}>
            {isKill ? t.nav.aiControl : t.aiControl.openQueue}
            <UiIcon name="arrow-right" size={13} />
          </Link>
        )}
      </div>
    </div>
  );
}
