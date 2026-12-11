import { useState } from 'react';
import { Icon } from '../Icon';
import { useI18n } from '../../i18n';
import { formatMoney } from '../../utils/money';
import type { MarketClock } from '../../types/market';
import {
  chartTimeLabels,
  formatHoverTimestamp,
  formatPercent,
  usd,
  usdSigned,
  type OverviewTotals,
  type OverviewTradingStats,
  type TimeRange,
} from './overviewFormatters';
import styles from '../../pages/AssetDetailPage.module.css';

interface PortfolioChartProps {
  data: number[];
  times?: number[];
  color: string;
  height?: number;
  fmt: (v: number) => string;
  labels: { start: string; change: string; current: string };
}

function PortfolioChart({
  data,
  times,
  color,
  height = 120,
  fmt,
  labels,
}: PortfolioChartProps) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  if (data.length < 2) return null;

  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const padding = { top: 8, right: 64, bottom: 24, left: 8 };
  const chartWidth = 560;
  const chartHeight = height;
  const graphWidth = chartWidth - padding.left - padding.right;
  const graphHeight = chartHeight - padding.top - padding.bottom;

  const points = data.map((v, i) => {
    const x = padding.left + (i / (data.length - 1)) * graphWidth;
    const y = padding.top + graphHeight - ((v - min) / range) * graphHeight;
    return { x, y, value: v };
  });

  const pathPoints = points.map((p) => `${p.x},${p.y}`).join(' ');
  const areaPoints = `${padding.left},${padding.top + graphHeight} ${pathPoints} ${padding.left + graphWidth},${padding.top + graphHeight}`;
  const yTicks = [min, (min + max) / 2, max];
  const timeLabels = times && times.length === data.length ? chartTimeLabels(times) : [];

  const startValue = data[0] ?? 0;
  const endValue = data[data.length - 1] ?? 0;
  const changeValue = endValue - startValue;
  const changePercent = startValue !== 0 ? ((changeValue / startValue) * 100).toFixed(2) : '0.00';
  const hoveredPoint = hoveredIndex !== null ? points[hoveredIndex] : null;

  return (
    <div className={styles.portfolioChart}>
      <svg
        width="100%"
        height="100%"
        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
        preserveAspectRatio="xMidYMid meet"
        className={styles.chartSvg}
        onMouseLeave={() => setHoveredIndex(null)}
      >
        <defs>
          <linearGradient id="portfolio-gradient" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={color} stopOpacity="0.25" />
            <stop offset="50%" stopColor={color} stopOpacity="0.1" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>

        <g className={styles.gridLines}>
          {[0, 0.25, 0.5, 0.75, 1].map((ratio, i) => (
            <line
              key={i}
              x1={padding.left}
              y1={padding.top + graphHeight * ratio}
              x2={padding.left + graphWidth}
              y2={padding.top + graphHeight * ratio}
              stroke="var(--border-light)"
              strokeWidth="1"
              strokeDasharray={i === 2 ? 'none' : '3,3'}
              opacity={i === 2 ? 0.5 : 0.3}
            />
          ))}
        </g>

        <polygon points={areaPoints} fill="url(#portfolio-gradient)" />

        <polyline
          points={pathPoints}
          fill="none"
          stroke={color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        <g className={styles.yAxis}>
          {yTicks.map((tick, i) => {
            const y = padding.top + graphHeight - ((tick - min) / range) * graphHeight;
            return (
              <text
                key={i}
                x={chartWidth - 4}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                fill="var(--text-tertiary)"
                fontSize="10"
                fontFamily="var(--font-mono)"
              >
                {fmt(tick)}
              </text>
            );
          })}
        </g>

        <g className={styles.xAxis}>
          {timeLabels.map((label, i) => {
            const x = padding.left + (i / Math.max(1, timeLabels.length - 1)) * graphWidth;
            return (
              <text
                key={i}
                x={x}
                y={chartHeight - 4}
                textAnchor="middle"
                fill="var(--text-muted)"
                fontSize="9"
                fontFamily="var(--font-mono)"
              >
                {label}
              </text>
            );
          })}
        </g>

        {points.map((point, i) => (
          <rect
            key={i}
            x={point.x - graphWidth / (data.length * 2)}
            y={padding.top}
            width={graphWidth / data.length}
            height={graphHeight}
            fill="transparent"
            onMouseEnter={() => setHoveredIndex(i)}
          />
        ))}

        {hoveredPoint && (
          <g>
            <line
              x1={hoveredPoint.x}
              y1={padding.top}
              x2={hoveredPoint.x}
              y2={padding.top + graphHeight}
              stroke={color}
              strokeWidth="1"
              strokeDasharray="4,4"
              opacity="0.6"
            />
            <circle
              cx={hoveredPoint.x}
              cy={hoveredPoint.y}
              r="5"
              fill={color}
              stroke="var(--bg-secondary)"
              strokeWidth="2"
            />
          </g>
        )}

        {points.length > 0 && points[0] && points[points.length - 1] && (
          <>
            <circle cx={points[0].x} cy={points[0].y} r="3" fill="var(--text-tertiary)" />
            <circle
              cx={points[points.length - 1]!.x}
              cy={points[points.length - 1]!.y}
              r="4"
              fill={color}
              stroke="var(--bg-secondary)"
              strokeWidth="2"
            />
          </>
        )}
      </svg>

      {hoveredPoint && hoveredIndex !== null && (
        <div
          className={styles.chartTooltip}
          style={{
            left: `${(hoveredPoint.x / chartWidth) * 100}%`,
            top: `${Math.max(4, ((hoveredPoint.y - 30) / chartHeight) * 100)}%`,
          }}
        >
          <span className={styles.tooltipValue}>{fmt(hoveredPoint.value)}</span>
          <span className={styles.tooltipIndex}>
            {formatHoverTimestamp(times, hoveredIndex)}
          </span>
        </div>
      )}

      <div className={styles.chartStats}>
        <div className={styles.chartStatItem}>
          <span className={styles.chartStatLabel}>{labels.start}</span>
          <span className={styles.chartStatValue}>{fmt(startValue)}</span>
        </div>
        <div className={styles.chartStatItem}>
          <span className={styles.chartStatLabel}>{labels.change}</span>
          <span className={`${styles.chartStatValue} ${changeValue >= 0 ? styles.positive : styles.negative}`}>
            {changeValue >= 0 ? '+' : ''}
            {fmt(changeValue)} ({changeValue >= 0 ? '+' : ''}
            {changePercent}%)
          </span>
        </div>
        <div className={styles.chartStatItem}>
          <span className={styles.chartStatLabel}>{labels.current}</span>
          <span className={styles.chartStatValue}>{fmt(endValue)}</span>
        </div>
      </div>
    </div>
  );
}

export interface OverviewHeroCardProps {
  accountId?: string | null;
  totals: OverviewTotals;
  tradingStats: OverviewTradingStats;
  performanceMetrics: {
    profitFactor: number;
    maxDrawdown: number;
  };
  portfolioHistoryData: number[];
  portfolioHistoryTimes: number[];
  equityLoading: boolean;
  timeRange: TimeRange;
  onTimeRangeChange: (range: TimeRange) => void;
  marketClock?: MarketClock | null;
  onNavigate: (path: string) => void;
}

export function OverviewHeroCard({
  accountId,
  totals,
  tradingStats,
  performanceMetrics,
  portfolioHistoryData,
  portfolioHistoryTimes,
  equityLoading,
  timeRange,
  onTimeRangeChange,
  marketClock,
  onNavigate,
}: OverviewHeroCardProps) {
  const { t } = useI18n();

  return (
    <section className={styles.heroSection}>
      <div className={styles.heroMain}>
        <div className={styles.portfolioHeader}>
          <div className={styles.portfolioLabel}>
            <Icon name="briefcase" size="sm" />
            <span>{t.assets.portfolioValue}</span>
          </div>
          <div className={styles.accountBadge}>
            <span>ID: {accountId || 'PTT-DEMO'}</span>
            <span className={styles.simulatedTag}>{t.assets.paperTrading}</span>
          </div>
        </div>

        <div className={styles.portfolioValue}>
          <span className={styles.currency}>$</span>
          <span className={styles.amount}>
            {totals.totalValue.toLocaleString('en-US', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
        </div>

        <div className={styles.portfolioMeta}>
          <div
            className={`${styles.changeIndicator} ${totals.totalPnl >= 0 ? styles.positive : styles.negative}`}
          >
            <Icon name={totals.totalPnl >= 0 ? 'trending-up' : 'trending-down'} size="xs" />
            <span>{formatPercent(totals.pnlPercent)}</span>
            <span className={styles.changeLabel}>{t.assets.onCost}</span>
          </div>
          <div className={styles.pnlIndicator}>
            <span
              className={`${styles.pnlValue} ${totals.totalPnl >= 0 ? styles.positive : styles.negative}`}
            >
              {usdSigned(totals.totalPnl)}
            </span>
            <span className={styles.pnlLabel}>{t.assets.totalPnl}</span>
          </div>
          <div className={styles.roiIndicator}>
            <span
              className={`${styles.roiValue} ${totals.roi >= 0 ? styles.positive : styles.negative}`}
            >
              {formatPercent(totals.roi)}
            </span>
            <span className={styles.roiLabel}>{t.assets.roi}</span>
          </div>
        </div>

        <div className={styles.metricsGrid}>
          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="wallet" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span className={styles.metricValue}>{usd(totals.availableBalance)}</span>
              <span className={styles.metricLabel}>{t.assets.availableCash}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="zap" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span className={styles.metricValue}>{usd(totals.buyingPower)}</span>
              <span className={styles.metricLabel}>{t.assets.buyingPower}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="layers" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span className={styles.metricValue}>{usd(totals.positionValue)}</span>
              <span className={styles.metricLabel}>{t.assets.positionValue}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="check-circle" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span
                className={`${styles.metricValue} ${totals.totalRealizedPnl >= 0 ? styles.positive : styles.negative}`}
              >
                {usdSigned(totals.totalRealizedPnl)}
              </span>
              <span className={styles.metricLabel}>{t.assets.realizedPnl}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="activity" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span
                className={`${styles.metricValue} ${totals.totalUnrealizedPnl >= 0 ? styles.positive : styles.negative}`}
              >
                {usdSigned(totals.totalUnrealizedPnl)}
              </span>
              <span className={styles.metricLabel}>{t.assets.unrealizedPnl}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="target" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span className={styles.metricValue}>
                {tradingStats.winRate === null ? '—' : `${tradingStats.winRate.toFixed(1)}%`}
              </span>
              <span className={styles.metricLabel}>{t.assets.winRate}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="bar-chart-2" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span className={styles.metricValue}>
                {performanceMetrics.profitFactor.toFixed(2)}
              </span>
              <span className={styles.metricLabel}>{t.assets.profitFactor}</span>
            </div>
          </div>

          <div className={styles.metricItem}>
            <div className={styles.metricIcon}>
              <Icon name="trending-down" size="xs" />
            </div>
            <div className={styles.metricContent}>
              <span
                className={`${styles.metricValue} ${performanceMetrics.maxDrawdown > 0 ? styles.negative : ''}`}
              >
                {performanceMetrics.maxDrawdown.toFixed(2)}%
              </span>
              <span className={styles.metricLabel}>{t.assets.maxDrawdown}</span>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.heroChart}>
        <div className={styles.chartHeader}>
          <span className={styles.chartTitle}>{t.assets.portfolioGrowth}</span>
          {portfolioHistoryData.length >= 2 && (
            <div className={styles.timeRangeSelector}>
              {(['1D', '7D', '30D', 'ALL'] as TimeRange[]).map((range) => (
                <button
                  key={range}
                  className={`${styles.timeRangeBtn} ${timeRange === range ? styles.active : ''}`}
                  onClick={() => onTimeRangeChange(range)}
                >
                  {range}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className={styles.chartContainer}>
          {portfolioHistoryData.length >= 2 ? (
            <PortfolioChart
              data={portfolioHistoryData}
              times={portfolioHistoryTimes}
              color={totals.totalPnl >= 0 ? 'var(--color-success)' : 'var(--color-error)'}
              height={130}
              fmt={(v) => formatMoney(v, 'USD', { decimals: 0 })}
              labels={{
                start: t.assets.startLabel,
                change: t.assets.changeLabel,
                current: t.assets.currentLabel,
              }}
            />
          ) : equityLoading ? (
            <div className={styles.chartEmpty}>
              <Icon name="bar-chart-2" size="lg" />
              <span>{t.assets.equityLoading}</span>
            </div>
          ) : (
            <div className={styles.chartEmpty}>
              <Icon name="bar-chart-2" size="lg" />
              <span>
                {timeRange !== '1D' && marketClock?.next_close
                  ? t.assets.equityFirstClose
                  : t.assets.equityUnavailable}
              </span>
            </div>
          )}
        </div>
      </div>

      <div className={styles.heroActions}>
        <button className={styles.primaryAction} onClick={() => onNavigate('/trade')}>
          <Icon name="activity" size="sm" />
          <span>{t.assets.actionTrade}</span>
        </button>
        <button className={styles.secondaryAction} onClick={() => onNavigate('/wallet')}>
          <Icon name="wallet" size="sm" />
          <span>{t.assets.actionDeposit}</span>
        </button>
        <button className={styles.tertiaryAction} onClick={() => onNavigate('/orders')}>
          <Icon name="layers" size="sm" />
          <span>{t.assets.actionOrders}</span>
        </button>
      </div>
    </section>
  );
}
