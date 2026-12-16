import { useEffect, useState } from 'react';
import { ApiError } from '../../services/apiClient';
import { EmptyState } from '../awesome-ui/EmptyState';
import { ToolApprovalCard, type ToolApprovalStatus } from '../awesome-ui/ToolApprovalCard';
import { MarketBadge, SegmentedTabs, StatusPill, SurfaceCard } from '../ui';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import type { AiProposal } from '../../types/ai';
import styles from './AiControl.module.css';

function mapProposalStatus(status: AiProposal['status']): ToolApprovalStatus {
  if (status === 'EXECUTED') return 'approved';
  if (status === 'REJECTED' || status === 'EXPIRED') return 'rejected';
  return 'pending';
}

function formatTtl(expiresAtIso: string, nowMs: number, expiredText: string): { label: string; urgent: boolean; expired: boolean } {
  const diffSec = Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000);
  if (!Number.isFinite(diffSec) || diffSec <= 0) {
    return { label: expiredText, urgent: true, expired: true };
  }
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return {
    label: m > 0 ? `${m}m ${s}s` : `${s}s`,
    urgent: diffSec < 60,
    expired: false,
  };
}

export function ProposalApprovalQueue() {
  const { t } = useI18n();
  const proposals = useAiControlStore((s) => s.proposals);
  const proposalFilter = useAiControlStore((s) => s.proposalFilter);
  const setProposalFilter = useAiControlStore((s) => s.setProposalFilter);
  const approveProposal = useAiControlStore((s) => s.approveProposal);
  const rejectProposal = useAiControlStore((s) => s.rejectProposal);
  const pendingProposalIds = useAiControlStore((s) => s.pendingProposalIds);
  const isActionLoading = useAiControlStore((s) => s.isActionLoading);

  const [driftErrors, setDriftErrors] = useState<Record<string, string>>({});
  const [rejectNotes, setRejectNotes] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasPending = proposals.some((p) => p.status === 'PENDING');
  useEffect(() => {
    if (!hasPending) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(id);
  }, [hasPending]);

  const handleApprove = async (proposalId: string, force = false) => {
    try {
      await approveProposal(proposalId, force);
      setDriftErrors((prev) => {
        const next = { ...prev };
        delete next[proposalId];
        return next;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        (msg.includes('AI_PRICE_DRIFT') || msg.toLowerCase().includes('drifted'))
      ) {
        setDriftErrors((prev) => ({ ...prev, [proposalId]: msg }));
      } else {
        setDriftErrors((prev) => {
          if (!(proposalId in prev)) return prev;
          const next = { ...prev };
          delete next[proposalId];
          return next;
        });
      }
    }
  };

  const handleReject = async (proposalId: string) => {
    try {
      await rejectProposal(proposalId, rejectNotes[proposalId]?.trim() || undefined);
    } catch {
      // store surfaces error & refreshes conflicting/expired proposals
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedTabs
          variant="capsule"
          size="sm"
          items={[
            { id: 'PENDING' as const, label: t.aiControl.pendingOnly },
            { id: 'ALL' as const, label: t.aiControl.allProposals },
          ]}
          value={proposalFilter}
          onChange={setProposalFilter}
          ariaLabel={t.aiControl.tabs.proposals}
        />
      </div>

      {proposals.length === 0 ? (
        <SurfaceCard padding="md">
          <EmptyState
            icon="sparkles"
            title={t.aiControl.noProposals}
            description={t.aiControl.noProposalsDesc}
          />
        </SurfaceCard>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {proposals.map((prop) => {
            const driftMsg = driftErrors[prop.proposal_id];
            const isHighRisk = prop.estimated_usd >= 1000 || prop.action_type === 'trigger';
            const side = String(prop.payload?.side ?? 'ORDER');
            const orderType = String(prop.payload?.order_type ?? '');
            const isPendingThis = Boolean(pendingProposalIds[prop.proposal_id]);
            const ttl = prop.status === 'PENDING' ? formatTtl(prop.expires_at, nowMs, t.aiControl.expiredTag) : null;
            const triggerOp = prop.payload?.operator === 'lte' ? '≤' : '≥';
            const triggerCondText =
              prop.action_type === 'trigger' && prop.payload?.threshold != null
                ? `${triggerOp} ${prop.payload.threshold}`
                : null;

            return (
              <SurfaceCard
                key={prop.proposal_id}
                glare
                variant={prop.status === 'PENDING' ? 'accent' : 'default'}
                padding="md"
                className="flex flex-col gap-3"
              >
                <div className={styles.metaRow}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-sm text-[var(--text-primary)]">
                      {prop.symbol}
                    </span>
                    <MarketBadge market={prop.market} />
                    <StatusPill tone={side.toUpperCase() === 'BUY' ? 'success' : 'danger'}>
                      {side.toUpperCase()} {orderType}
                    </StatusPill>
                    <StatusPill tone="ai">{prop.key_name}</StatusPill>
                  </div>
                  <StatusPill
                    tone={
                      prop.status === 'PENDING'
                        ? 'warning'
                        : prop.status === 'EXECUTED'
                          ? 'success'
                          : 'danger'
                    }
                    dot
                  >
                    {prop.status}
                  </StatusPill>
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs">
                  <div>
                    <div className="text-[var(--text-tertiary)]">{t.aiControl.estNotional}</div>
                    <div className="font-semibold text-[var(--text-primary)] tabular-nums">
                      ${prop.estimated_usd.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-tertiary)]">{t.aiControl.refPrice}</div>
                    <div className="font-semibold text-[var(--text-primary)] tabular-nums">
                      {prop.ref_price} {prop.currency}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--text-tertiary)]">
                      {ttl ? t.aiControl.expiresIn : t.aiControl.expiresAt}
                    </div>
                    <div
                      className={`font-medium tabular-nums ${
                        ttl?.expired
                          ? 'text-[var(--color-error)]'
                          : ttl?.urgent
                            ? 'text-[var(--color-warning)]'
                            : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {ttl ? ttl.label : new Date(prop.expires_at).toLocaleTimeString()}
                    </div>
                  </div>
                </div>

                {triggerCondText && (
                  <div className="text-xs text-[var(--text-secondary)]">
                    <span className="text-[var(--text-tertiary)]">{t.aiControl.triggerCondition}: </span>
                    <strong className="tabular-nums">{triggerCondText}</strong>
                    {prop.payload?.quantity_value != null && (
                      <span className="ml-2 tabular-nums">
                        ({String(prop.payload.quantity_value)}
                        {prop.payload.quantity_mode === 'percent' ? '%' : ''})
                      </span>
                    )}
                  </div>
                )}

                <div className={styles.reasonBox}>
                  <strong>{t.aiControl.thesisLabel}:</strong> {prop.ai_reason}
                  {prop.confidence != null && (
                    <span className="ml-2 text-[var(--text-tertiary)]">
                      ({t.aiControl.confidence}: {Math.round(prop.confidence * 100)}%)
                    </span>
                  )}
                </div>

                {prop.status === 'PENDING' && (
                  <input
                    type="text"
                    value={rejectNotes[prop.proposal_id] ?? ''}
                    onChange={(e) =>
                      setRejectNotes((prev) => ({ ...prev, [prop.proposal_id]: e.target.value }))
                    }
                    placeholder={t.aiControl.rejectReasonPlaceholder}
                    className={styles.input}
                  />
                )}

                {driftMsg && (
                  <div className={styles.driftAlert}>
                    <span>{driftMsg}</span>
                    <button
                      type="button"
                      disabled={isActionLoading || isPendingThis}
                      onClick={() => {
                        void handleApprove(prop.proposal_id, true);
                      }}
                      className={styles.killBtnDanger}
                    >
                      {t.aiControl.forceApproveDrift}
                    </button>
                  </div>
                )}

                <ToolApprovalCard
                  toolName={`${prop.action_type}:${prop.symbol}`}
                  description={prop.resolution_note || prop.proposal_id}
                  args={prop.payload}
                  risk={isHighRisk ? 'high' : 'low'}
                  status={mapProposalStatus(prop.status)}
                  disabled={isPendingThis}
                  labels={{
                    approve: t.aiControl.approve,
                    reject: t.aiControl.reject,
                    approved: t.aiControl.approvedLabel,
                    rejected: t.aiControl.rejectedLabel,
                    highRisk: t.aiControl.highRiskLabel,
                  }}
                  onApprove={() => {
                    void handleApprove(prop.proposal_id, false);
                  }}
                  onReject={() => {
                    void handleReject(prop.proposal_id);
                  }}
                />
              </SurfaceCard>
            );
          })}
        </div>
      )}
    </div>
  );
}
