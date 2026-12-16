import { useEffect, useRef, useState } from 'react';
import { AgentStepTimeline, type AgentStep } from '../awesome-ui/AgentStepTimeline';
import { CodeBlock } from '../awesome-ui/CodeBlock';
import { SectionHeader, StatusPill, SurfaceCard } from '../ui';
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
  const { t, locale } = useI18n();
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

  const circuit = status?.circuit_state ?? 'CLOSED';
  const guardSteps: AgentStep[] = [
    {
      id: 'kill-switch',
      title: locale === 'zh-CN' ? 'L1 · 全局 Kill Switch 急停闸门' : 'L1 · Kill Switch Gate',
      description: status?.kill_switch_active
        ? status.kill_switch_reason || t.aiControl.killSwitchActive
        : t.aiControl.killSwitchStandby,
      status: status?.kill_switch_active ? 'error' : 'done',
    },
    {
      id: 'circuit-breaker',
      title: locale === 'zh-CN' ? 'L2 · 熔断器与连续拒绝拦截' : 'L2 · Circuit Breaker State',
      description: `${circuit} · ${status?.consecutive_rejections ?? 0}/${policy?.max_consecutive_rejections ?? 5}`,
      status: circuit === 'OPEN' ? 'error' : circuit === 'HALF_OPEN' ? 'running' : 'done',
    },
    {
      id: 'agent-auth',
      title: locale === 'zh-CN' ? 'L3 · 北向 AgentKey 鉴权与市场白名单' : 'L3 · AgentKey Scope & Market Auth',
      description:
        locale === 'zh-CN'
          ? `已激活密钥: ${status?.keys_active ?? 0} / ${status?.keys_total ?? 0}`
          : `Active keys: ${status?.keys_active ?? 0} / ${status?.keys_total ?? 0}`,
      status: (status?.keys_active ?? 0) > 0 ? 'done' : 'pending',
    },
    {
      id: 'drawdown-guard',
      title: locale === 'zh-CN' ? 'L4 · 每日回撤限额保护' : 'L4 · Daily Drawdown Guard',
      description:
        locale === 'zh-CN'
          ? `最大单日净值回撤阈值: ${policy?.max_daily_drawdown_pct ?? 5}%`
          : `Max daily equity drawdown: ${policy?.max_daily_drawdown_pct ?? 5}%`,
      status: 'done',
    },
    {
      id: 'fx-notional',
      title: locale === 'zh-CN' ? 'L5 · 多市场 FX 统一折算风控' : 'L5 · Multi-Market FX Notional & Cap Guard',
      description: 'US / HK / JP / CN / CRYPTO → USD',
      status: 'done',
    },
    {
      id: 'hitl-drift',
      title: locale === 'zh-CN' ? 'L6 · HITL 人工审批队列与价格偏离校验' : 'L6 · HITL Approval & Price Drift Gate',
      description:
        locale === 'zh-CN'
          ? `TTL ${policy?.proposal_ttl_seconds ?? 300}s · 偏离阈值 ${policy?.max_price_drift_pct ?? 2}% · 待审批 ${status?.pending_proposals ?? 0}`
          : `TTL ${policy?.proposal_ttl_seconds ?? 300}s · Drift ${policy?.max_price_drift_pct ?? 2}% · Pending ${status?.pending_proposals ?? 0}`,
      status: (status?.pending_proposals ?? 0) > 0 ? 'running' : 'done',
    },
    {
      id: 'audit-ledger',
      title: locale === 'zh-CN' ? 'L7 · 审计归因账本记录' : 'L7 · Audit & Attribution Ledger',
      description:
        locale === 'zh-CN'
          ? `今日 AI 成交额: $${(status?.daily_ai_volume_usd ?? 0).toFixed(2)}`
          : `Today AI volume: $${(status?.daily_ai_volume_usd ?? 0).toFixed(2)}`,
      status: 'done',
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <SurfaceCard padding="md">
      <form onSubmit={handleSave} className="flex flex-col gap-4">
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
      </SurfaceCard>

      <SurfaceCard padding="md" className="flex flex-col gap-3">
        <SectionHeader
          uiIcon="layers"
          title={locale === 'zh-CN' ? '7 层 AI 风控检查链路实时状态' : '7-Layer AI Risk Guard Pipeline'}
          badge={
            <StatusPill
              tone={status?.kill_switch_active || circuit === 'OPEN' ? 'danger' : 'success'}
              dot
            >
              {status?.kill_switch_active
                ? 'HALTED'
                : circuit === 'OPEN'
                  ? 'CIRCUIT OPEN'
                  : 'ENFORCED'}
            </StatusPill>
          }
        />
        <AgentStepTimeline steps={guardSteps} />
      </SurfaceCard>

      <SurfaceCard padding="md" className="flex flex-col gap-3">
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
      </SurfaceCard>
    </div>
  );
}
