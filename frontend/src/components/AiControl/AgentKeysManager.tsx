import { useState } from 'react';
import { CodeBlock } from '../awesome-ui/CodeBlock';
import { EmptyState } from '../awesome-ui/EmptyState';
import { UiIcon } from '../awesome-ui/UiIcon';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import type { AgentScope, AiKeySummary, ExecutionMode } from '../../types/ai';
import styles from './AiControl.module.css';

const ALL_SCOPES: AgentScope[] = ['market:read', 'portfolio:read', 'trade:propose', 'trade:execute'];
const ALL_MARKETS = ['US', 'HK', 'JP', 'CN', 'CRYPTO'];

function parseNum(value: string, fallback: number): number {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : fallback;
}

export function AgentKeysManager() {
  const { t, locale } = useI18n();
  const keys = useAiControlStore((s) => s.keys);
  const newlyCreatedRawKey = useAiControlStore((s) => s.newlyCreatedRawKey);
  const dismissNewlyCreatedKey = useAiControlStore((s) => s.dismissNewlyCreatedKey);
  const createKey = useAiControlStore((s) => s.createKey);
  const patchKey = useAiControlStore((s) => s.patchKey);
  const revokeKey = useAiControlStore((s) => s.revokeKey);
  const isActionLoading = useAiControlStore((s) => s.isActionLoading);

  const [showForm, setShowForm] = useState(false);
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Form fields
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scopes, setScopes] = useState<AgentScope[]>(['market:read', 'portfolio:read', 'trade:propose']);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('hitl');
  const [allowedMarkets, setAllowedMarkets] = useState<string[]>(['US', 'CRYPTO']);
  const [allowedSymbolsText, setAllowedSymbolsText] = useState('');
  const [blockedSymbolsText, setBlockedSymbolsText] = useState('');
  const [maxOrderUsd, setMaxOrderUsd] = useState('1000');
  const [hitlThresholdUsd, setHitlThresholdUsd] = useState('500');
  const [maxDailyVolumeUsd, setMaxDailyVolumeUsd] = useState('5000');
  const [maxPositionPct, setMaxPositionPct] = useState('0.20');
  const [maxOpenTriggers, setMaxOpenTriggers] = useState('10');
  const [maxOrdersPerHour, setMaxOrdersPerHour] = useState('20');
  const [cooldownSeconds, setCooldownSeconds] = useState('5');
  const [expiresInDays, setExpiresInDays] = useState('');
  const [allowTriggers, setAllowTriggers] = useState(true);
  const [allowMargin, setAllowMargin] = useState(false);
  const [allowShortSell, setAllowShortSell] = useState(false);
  const [requireReason, setRequireReason] = useState(true);

  const resetFormDefaults = () => {
    setEditingKeyId(null);
    setName('');
    setDescription('');
    setScopes(['market:read', 'portfolio:read', 'trade:propose']);
    setExecutionMode('hitl');
    setAllowedMarkets(['US', 'CRYPTO']);
    setAllowedSymbolsText('');
    setBlockedSymbolsText('');
    setMaxOrderUsd('1000');
    setHitlThresholdUsd('500');
    setMaxDailyVolumeUsd('5000');
    setMaxPositionPct('0.20');
    setMaxOpenTriggers('10');
    setMaxOrdersPerHour('20');
    setCooldownSeconds('5');
    setExpiresInDays('');
    setAllowTriggers(true);
    setAllowMargin(false);
    setAllowShortSell(false);
    setRequireReason(true);
    setFormError(null);
  };

  const openEditForm = (k: AiKeySummary) => {
    setEditingKeyId(k.key_id);
    setName(k.name);
    setDescription(k.description || '');
    setScopes([...k.scopes]);
    setExecutionMode(k.policy.execution_mode);
    setAllowedMarkets([...k.policy.allowed_markets]);
    setAllowedSymbolsText(k.policy.allowed_symbols.join(', '));
    setBlockedSymbolsText(k.policy.blocked_symbols.join(', '));
    setMaxOrderUsd(String(k.policy.max_order_usd));
    setHitlThresholdUsd(String(k.policy.hitl_threshold_usd));
    setMaxDailyVolumeUsd(String(k.policy.max_daily_volume_usd));
    setMaxPositionPct(String(k.policy.max_position_pct));
    setMaxOpenTriggers(String(k.policy.max_open_triggers ?? 10));
    setMaxOrdersPerHour(String(k.policy.max_orders_per_hour));
    setCooldownSeconds(String(k.policy.cooldown_seconds));
    setExpiresInDays('');
    setAllowTriggers(Boolean(k.policy.allow_triggers));
    setAllowMargin(Boolean(k.policy.allow_margin));
    setAllowShortSell(Boolean(k.policy.allow_short_sell));
    setRequireReason(Boolean(k.policy.require_reason ?? true));
    setFormError(null);
    setShowForm(true);
  };

  const toggleScope = (sc: AgentScope) => {
    setScopes((prev) =>
      prev.includes(sc) ? (prev.length > 1 ? prev.filter((x) => x !== sc) : prev) : [...prev, sc],
    );
  };

  const toggleMarket = (mkt: string) => {
    setAllowedMarkets((prev) =>
      prev.includes(mkt) ? (prev.length > 1 ? prev.filter((x) => x !== mkt) : prev) : [...prev, mkt],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!editingKeyId && !name.trim()) {
      setFormError(t.aiControl.keyNameRequired);
      return;
    }
    const splitCsv = (txt: string) =>
      txt
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

    const posPctVal = parseNum(maxPositionPct, 0.2);
    if (!(posPctVal > 0 && posPctVal <= 1)) {
      setFormError('Max position ratio must be > 0 and <= 1 (e.g. 0.20 = 20%)');
      return;
    }

    const policyPayload = {
      execution_mode: executionMode,
      allowed_markets: allowedMarkets,
      allowed_symbols: splitCsv(allowedSymbolsText),
      blocked_symbols: splitCsv(blockedSymbolsText),
      max_order_usd: parseNum(maxOrderUsd, 1000),
      hitl_threshold_usd: parseNum(hitlThresholdUsd, 500),
      max_daily_volume_usd: parseNum(maxDailyVolumeUsd, 5000),
      max_position_pct: posPctVal,
      max_open_triggers: Math.max(0, Math.round(parseNum(maxOpenTriggers, 10))),
      max_orders_per_hour: Math.max(0, Math.round(parseNum(maxOrdersPerHour, 20))),
      cooldown_seconds: Math.max(0, Math.round(parseNum(cooldownSeconds, 5))),
      allow_triggers: allowTriggers,
      allow_margin: allowMargin,
      allow_short_sell: allowShortSell,
      require_reason: requireReason,
    };

    try {
      if (editingKeyId) {
        await patchKey(editingKeyId, {
          name: name.trim() || undefined,
          description: description.trim(),
          scopes,
          policy: policyPayload,
        });
      } else {
        await createKey({
          name: name.trim(),
          description: description.trim(),
          scopes,
          expires_in_days: expiresInDays.trim() ? Number(expiresInDays) : null,
          policy: policyPayload,
        });
      }
      resetFormDefaults();
      setShowForm(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {newlyCreatedRawKey && (
        <div className={styles.secretRevealCard}>
          <div className={styles.metaRow}>
            <div>
              <h4 className={styles.cardTitle}>
                {t.aiControl.oneTimeSecretTitle} — {newlyCreatedRawKey.keyName}
              </h4>
              <p className={styles.cardSub}>{t.aiControl.oneTimeSecretDesc}</p>
            </div>
            <button
              type="button"
              onClick={dismissNewlyCreatedKey}
              className={styles.btnSecondary}
            >
              {t.aiControl.dismissSecret}
            </button>
          </div>
          <CodeBlock
            code={newlyCreatedRawKey.rawKey}
            filename="X-AI-Key"
            language="secret"
            labels={{
              copy: t.aiControl.copyCode,
              copied: t.aiControl.copiedCode,
              failed: t.aiControl.copyFailed,
            }}
          />
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="text-xs text-[var(--text-tertiary)]">
          {t.aiControl.keysConfigured.replace('{count}', String(keys.length))}
        </div>
        <button
          type="button"
          onClick={() => {
            if (showForm) {
              resetFormDefaults();
              setShowForm(false);
            } else {
              resetFormDefaults();
              setShowForm(true);
            }
          }}
          className={styles.btnPrimary}
        >
          <UiIcon name={showForm ? 'x' : 'plus'} size={14} />
          {showForm ? t.common.cancel : t.aiControl.createKey}
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleSubmit} className={`${styles.panelCard} flex flex-col gap-4`}>
          {formError && (
            <div className="text-xs text-[var(--color-error)] font-medium">{formError}</div>
          )}

          <div className={styles.formGrid}>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.keyName}</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.aiControl.keyNamePlaceholder}
                className={styles.input}
                required
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.keyDescription}</label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t.aiControl.keyDescPlaceholder}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.executionMode}</label>
              <select
                value={executionMode}
                onChange={(e) => setExecutionMode(e.target.value as ExecutionMode)}
                className={styles.select}
              >
                <option value="hitl">{t.aiControl.modeHitl}</option>
                <option value="auto_with_overflow_hitl">{t.aiControl.modeOverflowHitl}</option>
                <option value="auto_strict">{t.aiControl.modeAutoStrict}</option>
                <option value="dry_run">{t.aiControl.modeDryRun}</option>
              </select>
            </div>
            {!editingKeyId && (
              <div>
                <label className={styles.fieldLabel}>{t.aiControl.expiresInDays}</label>
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                  placeholder="30"
                  className={styles.input}
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <div className={styles.fieldLabel}>{t.aiControl.scopes}</div>
              <div className={styles.pillGroup}>
                {ALL_SCOPES.map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => toggleScope(sc)}
                    className={`${styles.pillToggle} ${scopes.includes(sc) ? styles.pillToggleActive : ''}`}
                  >
                    {sc}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div className={styles.fieldLabel}>{t.aiControl.allowedMarkets}</div>
              <div className={styles.pillGroup}>
                {ALL_MARKETS.map((mkt) => (
                  <button
                    key={mkt}
                    type="button"
                    onClick={() => toggleMarket(mkt)}
                    className={`${styles.pillToggle} ${allowedMarkets.includes(mkt) ? styles.pillToggleActive : ''}`}
                  >
                    {mkt}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={styles.formGrid}>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.maxOrderUsd}</label>
              <input
                type="number"
                min={0}
                step="10"
                value={maxOrderUsd}
                onChange={(e) => setMaxOrderUsd(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.hitlThresholdUsd}</label>
              <input
                type="number"
                min={0}
                step="10"
                value={hitlThresholdUsd}
                onChange={(e) => setHitlThresholdUsd(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.maxDailyVolumeUsd}</label>
              <input
                type="number"
                min={0}
                step="50"
                value={maxDailyVolumeUsd}
                onChange={(e) => setMaxDailyVolumeUsd(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.maxPositionPct}</label>
              <input
                type="number"
                min={0.01}
                max={1}
                step="0.05"
                value={maxPositionPct}
                onChange={(e) => setMaxPositionPct(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.maxOrdersPerHour}</label>
              <input
                type="number"
                min={0}
                value={maxOrdersPerHour}
                onChange={(e) => setMaxOrdersPerHour(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.cooldownSeconds}</label>
              <input
                type="number"
                min={0}
                value={cooldownSeconds}
                onChange={(e) => setCooldownSeconds(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.maxOpenTriggers}</label>
              <input
                type="number"
                min={0}
                value={maxOpenTriggers}
                onChange={(e) => setMaxOpenTriggers(e.target.value)}
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.allowedSymbolsCsv}</label>
              <input
                type="text"
                value={allowedSymbolsText}
                onChange={(e) => setAllowedSymbolsText(e.target.value)}
                placeholder="SPY, NVDA, BTC-USD"
                className={styles.input}
              />
            </div>
            <div>
              <label className={styles.fieldLabel}>{t.aiControl.blockedSymbolsCsv}</label>
              <input
                type="text"
                value={blockedSymbolsText}
                onChange={(e) => setBlockedSymbolsText(e.target.value)}
                placeholder="TSLA"
                className={styles.input}
              />
            </div>
          </div>

          <div className={styles.inlineControls}>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={allowTriggers}
                onChange={(e) => setAllowTriggers(e.target.checked)}
              />
              {t.aiControl.allowTriggers}
            </label>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={allowMargin}
                onChange={(e) => setAllowMargin(e.target.checked)}
              />
              {t.aiControl.allowMargin}
            </label>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={allowShortSell}
                onChange={(e) => setAllowShortSell(e.target.checked)}
              />
              {t.aiControl.allowShortSell}
            </label>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={requireReason}
                onChange={(e) => setRequireReason(e.target.checked)}
              />
              {t.aiControl.requireReason}
            </label>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                resetFormDefaults();
                setShowForm(false);
              }}
              className={styles.btnSecondary}
            >
              {t.common.cancel}
            </button>
            <button type="submit" disabled={isActionLoading} className={styles.btnPrimary}>
              {editingKeyId ? t.aiControl.saveKeyChanges : t.aiControl.createKey}
            </button>
          </div>
        </form>
      )}

      {keys.length === 0 ? (
        <div className={styles.panelCard}>
          <EmptyState icon="lock" title={t.aiControl.noKeys} description={t.aiControl.noKeysDesc} />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {keys.map((k) => {
            const isActive = k.status === 'active';
            const isRevoked = k.status === 'revoked';
            const volPct =
              k.policy.max_daily_volume_usd > 0
                ? Math.min(100, (k.daily_volume_usd / k.policy.max_daily_volume_usd) * 100)
                : 0;

            return (
              <div key={k.key_id} className={styles.panelCard}>
                <div className={styles.metaRow}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-sm text-[var(--text-primary)]">{k.name}</span>
                    <code className="text-xs px-1.5 py-0.5 rounded bg-[var(--surface-secondary)] text-[var(--text-secondary)]">
                      {k.key_prefix}•••
                    </code>
                    <span
                      className={`${styles.badge} ${
                        isActive
                          ? styles.badgeSuccess
                          : isRevoked
                            ? styles.badgeDanger
                            : styles.badgeWarning
                      }`}
                    >
                      {isActive
                        ? t.aiControl.statusActive
                        : isRevoked
                          ? t.aiControl.statusRevoked
                          : t.aiControl.statusPaused}
                    </span>
                    <span className={`${styles.badge} ${styles.badgeInfo}`}>
                      {k.policy.execution_mode}
                    </span>
                  </div>

                  {!isRevoked && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isActionLoading}
                        onClick={() => openEditForm(k)}
                        className={styles.btnSecondary}
                      >
                        <UiIcon name="sliders" size={12} />
                        {t.aiControl.editKey}
                      </button>
                      <button
                        type="button"
                        disabled={isActionLoading}
                        onClick={() => {
                          void patchKey(k.key_id, { status: isActive ? 'paused' : 'active' });
                        }}
                        className={styles.btnSecondary}
                      >
                        {isActive ? t.aiControl.pauseKey : t.aiControl.resumeKey}
                      </button>

                      {confirmRevokeId === k.key_id ? (
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs text-[var(--color-error)]">
                            {t.aiControl.revokeConfirm}
                          </span>
                          <button
                            type="button"
                            disabled={isActionLoading}
                            onClick={() => {
                              void revokeKey(k.key_id);
                              setConfirmRevokeId(null);
                            }}
                            className={styles.killBtnDanger}
                          >
                            {t.common.confirm}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRevokeId(null)}
                            className={styles.btnSecondary}
                          >
                            {t.common.cancel}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(k.key_id)}
                          className={styles.btnDangerGhost}
                        >
                          {t.aiControl.revokeKey}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {k.description && <p className={styles.cardSub}>{k.description}</p>}

                <div className="flex flex-wrap gap-1.5 my-2.5">
                  {k.scopes.map((sc) => (
                    <span key={sc} className={`${styles.badge} ${styles.badgeNeutral}`}>
                      {sc}
                    </span>
                  ))}
                  {k.policy.allowed_markets.map((mkt) => (
                    <span key={mkt} className={`${styles.badge} ${styles.badgeInfo}`}>
                      {mkt}
                    </span>
                  ))}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-[var(--text-secondary)]">
                  <div>
                    {t.aiControl.maxOrderShort}: <strong>${k.policy.max_order_usd.toLocaleString()}</strong>
                  </div>
                  <div>
                    {t.aiControl.hitlThresholdShort}: <strong>${k.policy.hitl_threshold_usd.toLocaleString()}</strong>
                  </div>
                  <div>
                    {t.aiControl.dailyUsageShort}:{' '}
                    <strong>
                      ${k.daily_volume_usd.toFixed(0)} / ${k.policy.max_daily_volume_usd.toFixed(0)}
                    </strong>{' '}
                    ({volPct.toFixed(0)}%)
                  </div>
                  <div>
                    {t.aiControl.rateShort}: <strong>{k.policy.max_orders_per_hour}/hr</strong> ·{' '}
                    {k.last_used_at ? new Date(k.last_used_at).toLocaleString(locale) : t.aiControl.neverUsed}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
