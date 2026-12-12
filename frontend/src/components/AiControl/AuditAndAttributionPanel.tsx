import { EmptyState } from '../awesome-ui/EmptyState';
import { SpotlightGlareCard } from '../awesome-ui/SpotlightGlareCard';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import styles from './AiControl.module.css';

function outcomeClass(outcome: string): string {
  if (outcome === 'allowed') return styles.badgeSuccess;
  if (outcome === 'queued_hitl') return styles.badgeWarning;
  if (outcome === 'dry_run') return styles.badgeInfo;
  return styles.badgeDanger;
}

export function AuditAndAttributionPanel() {
  const { t } = useI18n();
  const auditEvents = useAiControlStore((s) => s.auditEvents);
  const attribution = useAiControlStore((s) => s.attribution);
  const keys = useAiControlStore((s) => s.keys);
  const auditKeyFilter = useAiControlStore((s) => s.auditKeyFilter);
  const auditOutcomeFilter = useAiControlStore((s) => s.auditOutcomeFilter);
  const setAuditFilters = useAiControlStore((s) => s.setAuditFilters);

  const human = attribution?.human ?? { label: 'human', orders_count: 0, volume_usd: 0, realized_pnl_usd: 0 };
  const aiTotal = attribution?.ai_total ?? { label: 'ai_total', orders_count: 0, volume_usd: 0, realized_pnl_usd: 0 };

  return (
    <div className="flex flex-col gap-4">
      <div className={styles.safetyGrid}>
        <SpotlightGlareCard
          className={`${styles.panelCard} !bg-[var(--surface-primary)] !border-[var(--border-primary)] !text-[var(--text-primary)]`}
        >
          <div className="text-xs text-[var(--text-tertiary)]">{t.aiControl.attributionHuman}</div>
          <div className="text-lg font-bold text-[var(--text-primary)] mt-1 tabular-nums">
            ${human.volume_usd.toFixed(2)}{' '}
            <span className="text-xs font-normal text-[var(--text-tertiary)]">
              ({human.orders_count} {t.aiControl.ordersLabel})
            </span>
          </div>
          <div
            className={`text-xs font-medium mt-1 tabular-nums ${
              human.realized_pnl_usd >= 0 ? 'text-[var(--color-success)]' : 'text-[var(--color-error)]'
            }`}
          >
            {t.aiControl.realizedPnlLabel}: {human.realized_pnl_usd >= 0 ? '+' : ''}
            ${human.realized_pnl_usd.toFixed(2)}
          </div>
        </SpotlightGlareCard>

        <SpotlightGlareCard
          className={`${styles.panelCard} !bg-[var(--surface-primary)] !border-[var(--border-primary)] !text-[var(--text-primary)]`}
        >
          <div className="text-xs text-[var(--text-tertiary)]">{t.aiControl.attributionAi}</div>
          <div className="text-lg font-bold text-[var(--text-primary)] mt-1 tabular-nums">
            ${aiTotal.volume_usd.toFixed(2)}{' '}
            <span className="text-xs font-normal text-[var(--text-tertiary)]">
              ({aiTotal.orders_count} {t.aiControl.ordersLabel})
            </span>
          </div>
          <div
            className={`text-xs font-medium mt-1 tabular-nums ${
              aiTotal.realized_pnl_usd >= 0 ? 'text-[var(--color-success)]' : 'text-[var(--color-error)]'
            }`}
          >
            {t.aiControl.realizedPnlLabel}: {aiTotal.realized_pnl_usd >= 0 ? '+' : ''}
            ${aiTotal.realized_pnl_usd.toFixed(2)}
          </div>
        </SpotlightGlareCard>
      </div>

      {attribution && attribution.by_key.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {attribution.by_key.map((bucket) => (
            <div key={bucket.key_id || bucket.label} className={`${styles.badge} ${styles.badgeNeutral}`}>
              <span>{bucket.label}</span>
              <span>· {bucket.orders_count}</span>
              <span>· ${bucket.volume_usd.toFixed(0)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <select
          value={auditKeyFilter ?? ''}
          onChange={(e) => setAuditFilters(e.target.value || null, auditOutcomeFilter)}
          className={`${styles.select} max-w-[220px]`}
          aria-label={t.aiControl.filterAllKeys}
        >
          <option value="">{t.aiControl.filterAllKeys}</option>
          {keys.map((k) => (
            <option key={k.key_id} value={k.key_id}>
              {k.name} ({k.key_prefix})
            </option>
          ))}
        </select>

        <select
          value={auditOutcomeFilter ?? ''}
          onChange={(e) => setAuditFilters(auditKeyFilter, e.target.value || null)}
          className={`${styles.select} max-w-[180px]`}
          aria-label={t.aiControl.filterAllOutcomes}
        >
          <option value="">{t.aiControl.filterAllOutcomes}</option>
          <option value="allowed">allowed</option>
          <option value="queued_hitl">queued_hitl</option>
          <option value="dry_run">dry_run</option>
          <option value="blocked">blocked</option>
          <option value="error">error</option>
        </select>
      </div>

      {auditEvents.length === 0 ? (
        <div className={styles.panelCard}>
          <EmptyState icon="clock" title={t.aiControl.noAuditEvents} />
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2 md:hidden">
            {auditEvents.map((ev) => (
              <div key={ev.id} className={styles.panelCard}>
                <div className={styles.metaRow}>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{ev.action}</span>
                    {ev.symbol && <span className="font-semibold text-[var(--text-primary)]">{ev.symbol}</span>}
                  </div>
                  <span className={`${styles.badge} ${outcomeClass(ev.outcome)}`}>{ev.outcome}</span>
                </div>
                <div className="flex flex-wrap justify-between gap-2 text-[11px] text-[var(--text-tertiary)] mt-1.5">
                  <span>
                    {ev.actor_role}
                    {ev.key_prefix ? ` (${ev.key_prefix})` : ''}
                  </span>
                  <span className="tabular-nums">
                    {ev.notional_usd != null ? `$${ev.notional_usd.toFixed(2)} · ` : ''}
                    {new Date(ev.created_at).toLocaleString()}
                  </span>
                </div>
                {(ev.block_code || ev.reason_text) && (
                  <div className="text-xs text-[var(--text-secondary)] mt-2 break-words">
                    {ev.block_code && (
                      <span className="font-mono text-[var(--color-error)] mr-1.5">[{ev.block_code}]</span>
                    )}
                    {ev.reason_text || '—'}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className={`${styles.tableWrap} hidden md:block`}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>{t.aiControl.auditTime}</th>
                  <th>{t.aiControl.auditActor}</th>
                  <th>{t.aiControl.auditAction}</th>
                  <th>{t.aiControl.auditSymbol}</th>
                  <th>{t.aiControl.auditNotional}</th>
                  <th>{t.aiControl.auditOutcome}</th>
                  <th>{t.aiControl.auditDetail}</th>
                </tr>
              </thead>
              <tbody>
                {auditEvents.map((ev) => (
                  <tr key={ev.id}>
                    <td className="tabular-nums text-[var(--text-tertiary)]">
                      {new Date(ev.created_at).toLocaleString()}
                    </td>
                    <td>
                      <span className="font-mono">{ev.actor_role}</span>
                      {ev.key_prefix && (
                        <div className="text-[10px] text-[var(--text-tertiary)]">{ev.key_prefix}</div>
                      )}
                    </td>
                    <td className="font-mono">{ev.action}</td>
                    <td>
                      {ev.symbol || '—'}
                      {ev.market ? ` (${ev.market})` : ''}
                    </td>
                    <td className="tabular-nums">
                      {ev.notional_usd != null ? `$${ev.notional_usd.toFixed(2)}` : '—'}
                    </td>
                    <td>
                      <span className={`${styles.badge} ${outcomeClass(ev.outcome)}`}>
                        {ev.outcome}
                      </span>
                    </td>
                    <td className={styles.detailCell}>
                      {ev.block_code && (
                        <span className="font-mono text-[var(--color-error)] mr-1.5">
                          [{ev.block_code}]
                        </span>
                      )}
                      {ev.reason_text || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
