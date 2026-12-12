import { useEffect, useRef, useState } from 'react';
import { CodeBlock } from '../awesome-ui/CodeBlock';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import styles from './AiControl.module.css';

function parseNum(value: string, fallback: number): number {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : fallback;
}

export function GlobalPolicyAndMcpPanel() {
  const { t } = useI18n();
  const status = useAiControlStore((s) => s.status);
  const patchPolicy = useAiControlStore((s) => s.patchPolicy);
  const isActionLoading = useAiControlStore((s) => s.isActionLoading);

  const policy = status?.policy;
  const [maxDrawdown, setMaxDrawdown] = useState(String(policy?.max_daily_drawdown_pct ?? 5));
  const [maxRejections, setMaxRejections] = useState(String(policy?.max_consecutive_rejections ?? 5));
  const [ttlSeconds, setTtlSeconds] = useState(String(policy?.proposal_ttl_seconds ?? 300));
  const [maxDriftPct, setMaxDriftPct] = useState(String(policy?.max_price_drift_pct ?? 2));
  const [isDirty, setIsDirty] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!policy || isDirty) return;
    setMaxDrawdown(String(policy.max_daily_drawdown_pct));
    setMaxRejections(String(policy.max_consecutive_rejections));
    setTtlSeconds(String(policy.proposal_ttl_seconds));
    setMaxDriftPct(String(policy.max_price_drift_pct));
  }, [policy, isDirty]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavedNotice(false);
    setSaveError(null);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    try {
      await patchPolicy({
        max_daily_drawdown_pct: parseNum(maxDrawdown, 5),
        max_consecutive_rejections: parseNum(maxRejections, 5),
        proposal_ttl_seconds: parseNum(ttlSeconds, 300),
        max_price_drift_pct: parseNum(maxDriftPct, 2),
      });
      setIsDirty(false);
      setSavedNotice(true);
      savedTimerRef.current = setTimeout(() => setSavedNotice(false), 3000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://trader.mangoqwq.com';
  const mcpConfig = JSON.stringify(
    {
      mcpServers: {
        'schwab-trader': {
          command: 'python3',
          args: ['-m', 'app.mcp_server', '--base-url', origin],
          env: {
            SCHWAB_AI_KEY: 'stk_agent_<paste_your_issued_key_here>',
          },
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="flex flex-col gap-4">
      <form onSubmit={handleSave} className={`${styles.panelCard} flex flex-col gap-4`}>
        <h3 className={styles.cardTitle}>{t.aiControl.tabs.policy}</h3>

        <div className={styles.formGrid}>
          <div>
            <label className={styles.fieldLabel}>{t.aiControl.dayDrawdownLimit}</label>
            <input
              type="number"
              step="0.5"
              min="0.1"
              max="100"
              value={maxDrawdown}
              onChange={(e) => {
                setMaxDrawdown(e.target.value);
                setIsDirty(true);
              }}
              className={styles.input}
            />
          </div>
          <div>
            <label className={styles.fieldLabel}>{t.aiControl.maxConsecutiveRejections}</label>
            <input
              type="number"
              min="1"
              max="100"
              value={maxRejections}
              onChange={(e) => {
                setMaxRejections(e.target.value);
                setIsDirty(true);
              }}
              className={styles.input}
            />
          </div>
          <div>
            <label className={styles.fieldLabel}>{t.aiControl.proposalTtlSeconds}</label>
            <input
              type="number"
              min="30"
              max="86400"
              value={ttlSeconds}
              onChange={(e) => {
                setTtlSeconds(e.target.value);
                setIsDirty(true);
              }}
              className={styles.input}
            />
          </div>
          <div>
            <label className={styles.fieldLabel}>{t.aiControl.maxPriceDriftPct}</label>
            <input
              type="number"
              step="0.1"
              min="0.05"
              max="50"
              value={maxDriftPct}
              onChange={(e) => {
                setMaxDriftPct(e.target.value);
                setIsDirty(true);
              }}
              className={styles.input}
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-3">
          {saveError ? (
            <span className="text-xs font-medium text-[var(--color-error)]">{saveError}</span>
          ) : savedNotice ? (
            <span className="text-xs font-medium text-[var(--color-success)]">
              {t.aiControl.globalPolicySaved}
            </span>
          ) : (
            <span />
          )}
          <button type="submit" disabled={isActionLoading} className={styles.btnPrimary}>
            {t.aiControl.saveGlobalPolicy}
          </button>
        </div>
      </form>

      <div className={`${styles.panelCard} flex flex-col gap-3`}>
        <div>
          <h3 className={styles.cardTitle}>{t.aiControl.mcpTitle}</h3>
          <p className={styles.cardSub}>{t.aiControl.mcpDesc}</p>
        </div>
        <CodeBlock
          code={mcpConfig}
          filename="claude_desktop_config.json"
          language="json"
          labels={{
            copy: t.aiControl.copyCode,
            copied: t.aiControl.copiedCode,
            failed: t.aiControl.copyFailed,
          }}
        />
      </div>
    </div>
  );
}
