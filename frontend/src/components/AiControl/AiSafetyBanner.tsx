import { useEffect, useState } from 'react';
import { AnimatedCounter } from '../awesome-ui/AnimatedCounter';
import { StatusIndicator } from '../awesome-ui/StatusIndicator';
import { UiIcon } from '../awesome-ui/UiIcon';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import styles from './AiControl.module.css';

export function AiSafetyBanner() {
  const { t, locale } = useI18n();
  const status = useAiControlStore((s) => s.status);
  const isLoading = useAiControlStore((s) => s.isLoading);
  const isActionLoading = useAiControlStore((s) => s.isActionLoading);
  const fetchAll = useAiControlStore((s) => s.fetchAll);
  const toggleKillSwitch = useAiControlStore((s) => s.toggleKillSwitch);
  const resetCircuit = useAiControlStore((s) => s.resetCircuit);

  const [reason, setReason] = useState('');
  const [cancelOrders, setCancelOrders] = useState(true);
  const [cancelTriggers, setCancelTriggers] = useState(true);
  const [confirmRelease, setConfirmRelease] = useState(false);

  const isKill = Boolean(status?.kill_switch_active);

  useEffect(() => {
    if (!isKill) setConfirmRelease(false);
  }, [isKill]);

  if (!status) {
    return (
      <div className={styles.panelCard}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <UiIcon
              name={isLoading ? 'refresh' : 'alert-triangle'}
              size={15}
              className={isLoading ? 'animate-spin' : 'text-[var(--color-warning)]'}
            />
            <span>
              {isLoading ? t.aiControl.loadingStatus : t.aiControl.statusUnavailable}
            </span>
          </div>
          {!isLoading && (
            <button
              type="button"
              onClick={() => {
                void fetchAll();
              }}
              className={styles.btnSecondary}
            >
              <UiIcon name="refresh" size={13} />
              {t.aiControl.retry}
            </button>
          )}
        </div>
      </div>
    );
  }

  const circuit = status.circuit_state ?? 'CLOSED';

  const handleEngageKillSwitch = () => {
    void toggleKillSwitch({
      active: true,
      reason: reason.trim() || undefined,
      cancel_open_ai_orders: cancelOrders,
      cancel_armed_ai_triggers: cancelTriggers,
    });
  };

  return (
    <div className={styles.safetySection}>
      <div className={styles.safetyGrid}>
        {/* Kill Switch Control */}
        <div className={isKill ? styles.killSwitchCardActive : styles.panelCard}>
          <div className={styles.killHeader}>
            <div>
              <div className="flex items-center gap-2">
                <StatusIndicator status={isKill ? 'offline' : 'online'} label={isKill ? 'STOP' : 'LIVE'} />
                <h3 className={styles.cardTitle}>
                  {isKill ? t.aiControl.killSwitchActive : t.aiControl.killSwitchStandby}
                </h3>
              </div>
              <p className={styles.cardSub}>
                {isKill
                  ? status.kill_switch_reason || t.aiControl.killSwitchBanner
                  : status.kill_switch_updated_at
                    ? `${new Date(status.kill_switch_updated_at).toLocaleString(locale)}`
                    : 'US / HK / JP / CN / CRYPTO'}
              </p>
            </div>
            {isKill ? (
              confirmRelease ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isActionLoading}
                    onClick={() => {
                      setConfirmRelease(false);
                      void toggleKillSwitch({ active: false });
                    }}
                    className={styles.killBtnRelease}
                  >
                    <UiIcon name="check-circle" size={14} />
                    {t.common.confirm}
                  </button>
                  <button
                    type="button"
                    disabled={isActionLoading}
                    onClick={() => setConfirmRelease(false)}
                    className={styles.btnSecondary}
                  >
                    {t.common.cancel}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isActionLoading}
                  onClick={() => setConfirmRelease(true)}
                  className={styles.killBtnRelease}
                >
                  <UiIcon name="check-circle" size={14} />
                  {t.aiControl.killSwitchRelease}
                </button>
              )
            ) : (
              <button
                type="button"
                disabled={isActionLoading}
                onClick={handleEngageKillSwitch}
                className={styles.killBtnDanger}
              >
                <UiIcon name="lock" size={14} />
                {t.aiControl.killSwitchActivate}
              </button>
            )}
          </div>

          {isKill && confirmRelease && (
            <p className="text-xs text-[var(--color-warning)] mt-2">{t.aiControl.releaseConfirm}</p>
          )}

          {!isKill && (
            <>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t.aiControl.killSwitchReasonPlaceholder}
                className={styles.input}
              />
              <div className={styles.inlineControls}>
                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={cancelOrders}
                    onChange={(e) => setCancelOrders(e.target.checked)}
                  />
                  {t.aiControl.killSwitchCancelOrders}
                </label>
                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={cancelTriggers}
                    onChange={(e) => setCancelTriggers(e.target.checked)}
                  />
                  {t.aiControl.killSwitchCancelTriggers}
                </label>
              </div>
            </>
          )}
        </div>

        {/* Circuit Breaker Card */}
        <div className={styles.panelCard}>
          <div className={styles.killHeader}>
            <div>
              <div className="flex items-center gap-2">
                <StatusIndicator
                  status={circuit === 'CLOSED' ? 'online' : circuit === 'HALF_OPEN' ? 'busy' : 'offline'}
                  label={circuit}
                />
                <h3 className={styles.cardTitle}>{t.aiControl.circuitState}</h3>
              </div>
              <p className={styles.cardSub}>
                {circuit === 'CLOSED'
                  ? t.aiControl.circuitClosed
                  : circuit === 'HALF_OPEN'
                    ? t.aiControl.circuitHalfOpen
                    : t.aiControl.circuitOpen}
                {status?.circuit_reason ? ` · ${status.circuit_reason}` : ''}
              </p>
            </div>

            <span
              className={`${styles.badge} ${
                circuit === 'CLOSED'
                  ? styles.badgeSuccess
                  : circuit === 'HALF_OPEN'
                    ? styles.badgeWarning
                    : styles.badgeDanger
              }`}
            >
              {circuit}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
            <span>
              {t.aiControl.maxConsecutiveRejections}:{' '}
              <strong>
                {status?.consecutive_rejections ?? 0} / {status?.policy.max_consecutive_rejections ?? 5}
              </strong>
            </span>
            {status.day_start_equity != null && (
              <span>
                {t.aiControl.anchorEquity}: <strong>${status.day_start_equity.toLocaleString()}</strong>
              </span>
            )}
          </div>

          {circuit !== 'CLOSED' && (
            <div className="flex flex-wrap gap-2 mt-3">
              {circuit === 'OPEN' && (
                <button
                  type="button"
                  disabled={isActionLoading}
                  onClick={() => {
                    void resetCircuit('HALF_OPEN', 'Manual probe from UI');
                  }}
                  className={styles.btnSecondary}
                >
                  {t.aiControl.circuitResetHalfOpen}
                </button>
              )}
              <button
                type="button"
                disabled={isActionLoading}
                onClick={() => {
                  void resetCircuit('CLOSED', 'Manual reset from UI');
                }}
                className={styles.btnPrimary}
              >
                {t.aiControl.circuitResetClosed}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* KPI Strip */}
      <div className={styles.kpiRow}>
        <div className={styles.kpiCard}>
          <div className={styles.kpiLabel}>{t.aiControl.pendingProposals}</div>
          <div className={styles.kpiValue}>
            <AnimatedCounter target={status?.pending_proposals ?? 0} decimals={0} duration={400} />
          </div>
        </div>
        <div className={styles.kpiCard}>
          <div className={styles.kpiLabel}>{t.aiControl.activeKeys}</div>
          <div className={styles.kpiValue}>
            {status?.keys_active ?? 0} <span className="text-xs font-normal text-[var(--text-tertiary)]">/ {status?.keys_total ?? 0}</span>
          </div>
        </div>
        <div className={styles.kpiCard}>
          <div className={styles.kpiLabel}>{t.aiControl.dailyVolumeUsd}</div>
          <div className={styles.kpiValue}>
            <AnimatedCounter target={status?.daily_ai_volume_usd ?? 0} prefix="$" decimals={2} duration={400} />
          </div>
        </div>
      </div>
    </div>
  );
}
