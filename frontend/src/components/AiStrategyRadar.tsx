import React from 'react';
import { ModelContext, Quote } from '../types';
import { UiIcon } from './awesome-ui/UiIcon';
import { Icon } from './Icon';
import { StatusPill, SurfaceCard } from './ui';

interface AiStrategyRadarProps {
  modelContext: ModelContext | null;
  quote?: Quote;
  onApplyRecommendation: (rec: { side: 'BUY' | 'SELL'; price: number; stopPrice?: number }) => void;
}

export const AiStrategyRadar: React.FC<AiStrategyRadarProps> = ({
  modelContext,
  quote,
  onApplyRecommendation
}) => {
  const [copied, setCopied] = React.useState(false);

  const indicators = modelContext?.technical_indicators;
  // Real quotes only. The backend reports `real_time_quote`; `latest_quote` is the
  // legacy key kept for older payloads. Without a price there is nothing to score,
  // so the panel renders an unavailable state instead of inventing one.
  const lastPrice: number | null =
    quote?.last ?? modelContext?.real_time_quote?.last ?? modelContext?.latest_quote?.last ?? null;
  const trend = indicators?.trend;
  const rsi: number | null = typeof indicators?.rsi_14 === 'number' ? indicators.rsi_14 : null;

  // Transparent heuristic factor model over the broker's own indicators.
  const hasReading = lastPrice !== null && lastPrice > 0 && rsi !== null;
  const longProb = !hasReading
    ? 0
    : trend === 'BULLISH'
      ? Math.min(88, Math.round(55 + (100 - rsi) * 0.25))
      : rsi < 35
        ? 65
        : 28;
  const shortProb = 100 - longProb;
  const momentumScore = !hasReading
    ? 0
    : Math.min(100, Math.max(10, Math.round(rsi * 0.9 + (trend === 'BULLISH' ? 20 : -10))));

  // Heuristic brackets: ±2.5% target / ±1.2% stop (explicitly labelled in the UI).
  const isBull = hasReading && longProb >= 50;
  const recSide: 'BUY' | 'SELL' = isBull ? 'BUY' : 'SELL';
  const targetPrice = lastPrice === null ? null : (isBull ? lastPrice * 1.025 : lastPrice * 0.975);
  const stopLossPrice = lastPrice === null ? null : (isBull ? lastPrice * 0.988 : lastPrice * 1.012);

  const handleCopyApi = () => {
    navigator.clipboard.writeText(`${window.location.origin}/api/market/model-context?symbol=${modelContext?.symbol || 'SPY'}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="h-full flex flex-col justify-between gap-2 text-xs font-sans select-none p-3 text-[var(--text-primary)]">
      {/* Top Header */}
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-[var(--ai-accent-bg)] border border-[var(--ai-accent-border)] text-[var(--ai-accent)]">
            <UiIcon name="cpu" size={14} />
          </div>
          <div className="font-bold text-[var(--text-primary)] flex items-center gap-2">
            <span>Multi-Factor Signal Radar</span>
            <StatusPill tone="ai" className="text-[10px] font-mono">
              RSI14 + SMA20
            </StatusPill>
          </div>
        </div>

        <button
          type="button"
          onClick={handleCopyApi}
          className="text-[10px] font-mono px-2.5 py-1 rounded-md bg-[var(--surface-secondary)] hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)] transition-colors flex items-center gap-1"
        >
          <UiIcon
            name={copied ? 'check' : 'copy'}
            size={11}
            className={copied ? 'text-[var(--color-price-up)]' : 'text-[var(--accent)]'}
          />
          <span>JSON API</span>
        </button>
      </div>

      {/* Middle: Probabilities & Factors Grid */}
      <div className="grid grid-cols-3 gap-2.5 my-1">
        {/* Signal & Probabilities */}
        <SurfaceCard padding="sm" className="space-y-1.5">
          <div className="flex justify-between items-center text-[10px] text-[var(--text-tertiary)]">
            <span>Prediction</span>
            <StatusPill
              tone={!hasReading ? 'neutral' : isBull ? 'success' : 'danger'}
              dot={hasReading}
            >
              {hasReading ? (isBull ? 'ACCUMULATE' : 'TRIM/SHORT') : 'NO DATA'}
            </StatusPill>
          </div>
          <div className="text-base font-bold font-mono text-[var(--text-primary)]">
            {hasReading ? `${longProb}%` : '—'}{' '}
            <span className="text-[10px] text-[var(--text-tertiary)] font-sans font-normal">
              Heuristic score
            </span>
          </div>
          <div className="h-1.5 w-full bg-[var(--surface-tertiary)] rounded-full overflow-hidden flex">
            <div className="bg-[var(--color-price-up)] h-full transition-all" style={{ width: `${longProb}%` }} />
            <div className="bg-[var(--color-price-down)] h-full transition-all" style={{ width: `${shortProb}%` }} />
          </div>
        </SurfaceCard>

        {/* Momentum & RSI */}
        <SurfaceCard padding="sm" className="space-y-1.5 font-mono">
          <div className="flex justify-between items-center text-[10px] text-[var(--text-tertiary)] font-sans">
            <span>Momentum</span>
            <span className="text-[var(--accent)] font-semibold">
              {hasReading ? `${momentumScore}/100` : '—'}
            </span>
          </div>
          <div className="text-sm font-bold text-[var(--text-primary)]">
            RSI: {rsi === null ? '—' : rsi.toFixed(1)}
          </div>
          <div className="text-[10px] text-[var(--text-secondary)] font-sans">
            {rsi === null
              ? '等待实时行情'
              : rsi > 70
                ? 'Overbought zone'
                : rsi < 30
                  ? 'Oversold zone'
                  : 'Neutral continuation'}
          </div>
        </SurfaceCard>

        {/* Target and Stop Levels */}
        <SurfaceCard padding="sm" className="space-y-1.5 font-mono">
          <div className="flex justify-between items-center text-[10px] text-[var(--text-tertiary)] font-sans">
            <span className="flex items-center gap-1">
              <Icon name="target" size="xs" className="text-[var(--color-price-up)]" />
              Target
            </span>
            <span className="text-[var(--color-price-up)] font-bold">
              {targetPrice === null ? '—' : `$${targetPrice.toFixed(2)}`}
            </span>
          </div>
          <div className="flex justify-between items-center text-[10px] text-[var(--text-tertiary)] font-sans">
            <span className="flex items-center gap-1">
              <Icon name="shield" size="xs" className="text-[var(--color-price-down)]" />
              Stop
            </span>
            <span className="text-[var(--color-price-down)] font-bold">
              {stopLossPrice === null ? '—' : `$${stopLossPrice.toFixed(2)}`}
            </span>
          </div>
          <div className="text-[9px] text-[var(--text-tertiary)] font-sans">
            Heuristic ±2.5% / ±1.2% brackets
          </div>
        </SurfaceCard>
      </div>

      {/* Action Footer */}
      <div className="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)]">
        <span className="text-[10px] text-[var(--text-tertiary)] font-mono">
          Basis: RSI(14) + SMA(20) from /api/market/model-context
        </span>
        <button
          type="button"
          disabled={!hasReading}
          onClick={() => {
            if (lastPrice === null) return;
            onApplyRecommendation({
              side: recSide,
              price: lastPrice,
              stopPrice: stopLossPrice ?? undefined,
            });
          }}
          className="px-2.5 py-1 rounded-lg bg-[var(--ai-accent-bg)] hover:opacity-90 text-[var(--ai-accent)] border border-[var(--ai-accent-border)] font-semibold text-[10px] flex items-center gap-1 transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <span>{hasReading ? `Auto-fill ${recSide} Setup` : 'Auto-fill unavailable'}</span>
          <Icon
            name={isBull ? 'trending-up' : 'trending-down'}
            size="xs"
            className={isBull ? 'text-[var(--color-price-up)]' : 'text-[var(--color-price-down)]'}
          />
        </button>
      </div>
    </div>
  );
};
