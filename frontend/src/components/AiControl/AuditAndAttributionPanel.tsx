import { EmptyState } from '../awesome-ui/EmptyState';
import { ToolCallBadge } from '../awesome-ui/ToolCallBadge';
import { SectionHeader, StatTile, StatusPill, SurfaceCard, type PillTone } from '../ui';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import styles from './AiControl.module.css';

function outcomeTone(outcome: string): PillTone {
  if (outcome === 'allowed') return 'success';
  if (outcome === 'queued_hitl') return 'warning';
  if (outcome === 'dry_run') return 'info';
  return 'danger';
}

export function AuditAndAttributionPanel() {
  const { t, locale } = useI18n();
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
        <StatTile
          label={t.aiControl.attributionHuman}
          value={human.volume_usd}
          prefix="$"
          decimals={2}
          icon="layers"
          tone="blue"
          badge={
            <StatusPill tone="neutral">
              {human.orders_count} {t.aiControl.ordersLabel}
            </StatusPill>
          }
          subValue={
            <span
              className={
                human.realized_pnl_usd >= 0 ? 'text-[var(--color-success)]' : 'text-[var(--color-error)]'
              }
            >
              {t.aiControl.realizedPnlLabel}: {human.realized_pnl_usd >= 0 ? '+' : ''}$
              {human.realized_pnl_usd.toFixed(2)}
            </span>
          }
        />

        <StatTile
          label={t.aiControl.attributionAi}
          value={aiTotal.volume_usd}
          prefix="$"
          decimals={2}
          icon="zap"
          tone="purple"
          highlight
          badge={
            <StatusPill tone="ai">
              {aiTotal.orders_count} {t.aiControl.ordersLabel}
            </StatusPill>
          }
          subValue={
            <span
              className={
                aiTotal.realized_pnl_usd >= 0 ? 'text-[var(--color-success)]' : 'text-[var(--color-error)]'
              }
            >
              {t.aiControl.realizedPnlLabel}: {aiTotal.realized_pnl_usd >= 0 ? '+' : ''}$
              {aiTotal.realized_pnl_usd.toFixed(2)}
            </span>
          }
        />
      </div>

      {attribution && attribution.by_key.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {attribution.by_key.map((bucket) => (
            <StatusPill key={bucket.key_id || bucket.label} tone="neutral">
              <span>{bucket.label}</span>
              <span>· {bucket.orders_count}</span>
              <span>· ${bucket.volume_usd.toFixed(0)}</span>
            </StatusPill>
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
        <SurfaceCard padding="md">
          <EmptyState icon="clock" title={t.aiControl.noAuditEvents} />
        </SurfaceCard>
      ) : (
        <>
          <div className="flex flex-col gap-2 md:hidden">
            {auditEvents.map((ev) => (
              <SurfaceCard key={ev.id} padding="md">
                <div className={styles.metaRow}>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{ev.action}</span>
                    {ev.symbol && <span className="font-semibold text-[var(--text-primary)]">{ev.symbol}</span>}
                  </div>
                  <StatusPill tone={outcomeTone(ev.outcome)}>{ev.outcome}</StatusPill>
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
              </SurfaceCard>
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
                      <StatusPill tone={outcomeTone(ev.outcome)}>{ev.outcome}</StatusPill>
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

          {/* Expandable Recent Tool Call Inspector */}
          <SurfaceCard padding="md" className="flex flex-col gap-2">
            <SectionHeader
              uiIcon="terminal"
              title={locale === 'zh-CN' ? '近期 Agent 工具调用检查器' : 'Recent Tool Call Inspector'}
              badge={<StatusPill tone="ai">{Math.min(5, auditEvents.length)}</StatusPill>}
            />
            <div className="flex flex-col">
              {auditEvents.slice(0, 5).map((ev) => (
                <ToolCallBadge
                  key={`tool-${ev.id}`}
                  name={`${ev.action}${ev.symbol ? ` · ${ev.symbol}` : ''}`}
                  status={
                    ev.outcome === 'allowed' || ev.outcome === 'queued_hitl' || ev.outcome === 'dry_run'
                      ? 'success'
                      : 'error'
                  }
                  args={{
                    actor: ev.key_prefix ? `${ev.actor_role} (${ev.key_prefix})` : ev.actor_role,
                    market: ev.market ?? undefined,
                    notional_usd: ev.notional_usd ?? undefined,
                    created_at: ev.created_at,
                  }}
                  output={ev.reason_text || ev.outcome}
                  error={ev.block_code || undefined}
                />
              ))}
            </div>
          </SurfaceCard>
        </>
      )}
    </div>
  );
}
