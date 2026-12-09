import { useMemo, useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import Decimal from 'decimal.js';
import { useWalletStore, selectAccount } from '../store/walletStore';
import { useTradingStore } from '../store/tradingStore';
import { useWatchlistStore } from '../store/watchlistStore';
import { useAutomationStore } from '../store/automationStore';
import { useMarketsStore, MARKET_CODES, marketCodeOfSymbol } from '../store/marketsStore';
import { useMarketStore, selectMarketClock } from '../store/marketStore';
import { useI18n } from '../i18n';
import { useIsMobile } from '../hooks/useMediaQuery';
import { MobileHeader } from '../components/Layout';
import { Icon, IconName } from '../components/Icon';
import { Sparkline } from '../components/Chart/Sparkline';
import { SpotlightGlareCard } from '../components/awesome-ui/SpotlightGlareCard';
import { StatusIndicator, type StatusType } from '../components/awesome-ui/StatusIndicator';
import { EmptyState } from '../components/awesome-ui/EmptyState';
import { AnimatedCounter } from '../components/awesome-ui/AnimatedCounter';
import { formatMoney, formatPriceByDecimals, priceDecimalsFor, usdValue } from '../utils/money';
import { apiFetch } from '../services/apiClient';
import {
  fetchAllMarketsTickers,
  fetchCryptoLeaders,
  fetchGlobalIndices,
  type CryptoLeadersResponse,
  type GlobalIndicesResponse,
  type MarketIndexQuote,
  type MarketTicker,
} from '../services/marketDataService';
import type { Position } from '../types/trading';
import type { MarketClockInfo, MarketCode, SessionState } from '../types/markets';
import styles from './AssetDetailPage.module.css';

type TimeRange = '1D' | '7D' | '30D' | 'ALL';
type SortField = 'value' | 'balance' | 'pnl' | 'pnlPercent';
type SortOrder = 'asc' | 'desc';

/** Venue equity curve (Alpaca + virtual merged portfolio history). */
type EquityHistory = { points: { time: number; equity: number }[] };

const HISTORY_PARAMS: Record<TimeRange, string> = {
  '1D': 'period=1D&timeframe=5Min',
  '7D': 'period=1W&timeframe=1D',
  '30D': 'period=1M&timeframe=1D',
  'ALL': 'period=ALL&timeframe=1D',
};

function formatCompactUsd(value: number, decimals = 2): string {
  if (Math.abs(value) >= 1_000_000_000_000) return `$${(value / 1_000_000_000_000).toFixed(2)}T`;
  if (Math.abs(value) >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 1_000) return `$${(value / 1_000).toFixed(2)}K`;
  return `$${value.toFixed(decimals)}`;
}

function formatQtyClean(raw: string | number, decimals = 2): string {
  const num = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!Number.isFinite(num)) return '0';
  if (Math.abs(num % 1) < 1e-8) return num.toFixed(decimals === 0 ? 0 : 0);
  return Number(num.toFixed(6)).toString();
}

function formatPercent(value: number): string {
  const prefix = value >= 0 ? '+' : '';
  return `${prefix}${value.toFixed(2)}%`;
}

function usd(value: number): string {
  return formatMoney(value, 'USD');
}

function usdSigned(value: number): string {
  return formatMoney(value, 'USD', { signed: true });
}

/**
 * 从真实数据点时间戳生成 4 个横轴刻度：首、两个内插点、尾。
 * Alpaca 时间戳锚定美股交易日，标签固定按 America/New_York 渲染——
 * 否则东八区浏览器会把日内曲线标成 "22:30–05:00"。日线显示 "Nov 11"，
 * 跨年补年份；日内显示 "HH:MM"。纯函数便于测试。
 */
export function chartTimeLabels(times: number[]): string[] {
  const n = times.length;
  if (n < 2) return [];
  const indices = [0, Math.round((n - 1) / 3), Math.round((2 * (n - 1)) / 3), n - 1];
  const span = times[n - 1] - times[0];
  const intraday = span < 24 * 60 * 60;
  const ET = 'America/New_York';
  const fmtDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: ET });
  const fmtYear = new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: ET });
  const fmtTime = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: ET });
  return indices.map((idx) => {
    const d = new Date(times[idx] * 1000);
    const label = intraday ? fmtTime.format(d) : fmtDay.format(d);
    return !intraday && span > 365 * 24 * 60 * 60
      ? `${label} ${fmtYear.format(d)}`
      : label;
  });
}

function formatHoverTimestamp(times: number[] | undefined, idx: number): string {
  if (!times || idx < 0 || idx >= times.length) return '';
  const ts = times[idx];
  if (!Number.isFinite(ts)) return '';
  const span = times.length >= 2 ? times[times.length - 1]! - times[0]! : 0;
  const intraday = span > 0 && span < 24 * 60 * 60;
  const d = new Date(ts * 1000);
  const ET = 'America/New_York';
  return intraday
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: ET,
      }).format(d)
    : new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: ET,
      }).format(d);
}

function PortfolioChart({
  data,
  times,
  color,
  height = 120,
  fmt,
  labels,
}: {
  data: number[];
  times?: number[];
  color: string;
  height?: number;
  fmt: (v: number) => string;
  labels: { start: string; change: string; current: string };
}) {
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

function StatCard({
  label,
  value,
  subValue,
  icon,
  color,
  onClick,
}: {
  label: string;
  value: string | number;
  subValue?: string;
  icon: IconName;
  color: 'blue' | 'green' | 'orange' | 'purple' | 'red';
  onClick?: () => void;
}) {
  const colorMap = {
    blue: 'var(--color-info)',
    green: 'var(--color-success)',
    orange: 'var(--color-warning)',
    purple: '#8b5cf6',
    red: 'var(--color-error)',
  };

  return (
    <SpotlightGlareCard
      glareOpacity={0.14}
      enableTilt={false}
      onClick={onClick}
      className={`!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none ${onClick ? styles.clickable : ''}`}
      style={{ '--stat-color': colorMap[color] } as React.CSSProperties}
    >
      <div className={styles.statCard} style={{ border: 'none', background: 'transparent' }}>
        <div className={styles.statIcon}>
          <Icon name={icon} size="sm" />
        </div>
        <div className={styles.statContent}>
          <span className={styles.statValue}>
            {typeof value === 'number'
              ? (value === 0 ? '0' : <AnimatedCounter target={value} duration={650} />)
              : value}
          </span>
          <span className={styles.statLabel}>{label}</span>
          {subValue && <span className={styles.statSub}>{subValue}</span>}
        </div>
      </div>
    </SpotlightGlareCard>
  );
}

function ActivityItem({
  type,
  title,
  description,
  time,
  value,
  isPositive,
}: {
  type: 'trade' | 'order' | 'trigger' | 'deposit';
  title: string;
  description: string;
  time: string;
  value?: string;
  isPositive?: boolean;
}) {
  const iconMap: Record<'trade' | 'order' | 'trigger' | 'deposit', IconName> = {
    trade: 'repeat',
    order: 'check-circle',
    trigger: 'zap',
    deposit: 'download',
  };

  const colorMap = {
    trade: styles.activityTrade,
    order: styles.activityOrder,
    trigger: styles.activityTrigger,
    deposit: styles.activityDeposit,
  };

  return (
    <div className={styles.activityItem}>
      <div className={`${styles.activityIcon} ${colorMap[type]}`}>
        <Icon name={iconMap[type]} size="xs" />
      </div>
      <div className={styles.activityContent}>
        <div className={styles.activityHeader}>
          <span className={styles.activityTitle}>{title}</span>
          <span className={styles.activityTime}>{time}</span>
        </div>
        <span className={styles.activityDesc}>{description}</span>
      </div>
      {value && (
        <span className={`${styles.activityValue} ${isPositive === true ? styles.positive : isPositive === false ? styles.negative : ''}`}>
          {value}
        </span>
      )}
    </div>
  );
}

function sessionDotClass(session?: SessionState): string {
  if (session === 'open') return styles.sessionDotOpen;
  if (session === 'break') return styles.sessionDotBreak;
  if (session === 'pre') return styles.sessionDotPre;
  return '';
}

function sessionToIndicatorStatus(session?: SessionState): StatusType {
  if (session === 'open') return 'online';
  if (session === 'break' || session === 'pre') return 'connecting';
  return 'offline';
}

export function AssetDetailPage() {
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const navigate = useNavigate();

  const [timeRange, setTimeRange] = useState<TimeRange>('30D');
  const [equityHistory, setEquityHistory] = useState<EquityHistory | null>(null);
  const [equityLoading, setEquityLoading] = useState(true);
  const [indicesResp, setIndicesResp] = useState<GlobalIndicesResponse | null>(null);
  const [cryptoLeaders, setCryptoLeaders] = useState<CryptoLeadersResponse | null>(null);
  const [allTickers, setAllTickers] = useState<MarketTicker[]>([]);
  const [refreshingMarkets, setRefreshingMarkets] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState<SortField>('value');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');

  const account = useWalletStore(selectAccount);
  const brokerMetrics = useWalletStore((state) => state.brokerMetrics);
  const performanceMetrics = useWalletStore((state) => state.performanceMetrics);
  const fetchPortfolio = useWalletStore((state) => state.fetchPortfolio);
  const positions = useTradingStore((state) => state.positions);
  const orders = useTradingStore((state) => state.orders);
  const fetchOrders = useTradingStore((state) => state.fetchOrders);
  const triggers = useAutomationStore((state) => state.triggers);
  const executionLogs = useAutomationStore((state) => state.executionLogs);
  const setSelectedSymbol = useWatchlistStore((state) => state.setSelectedSymbol);
  const addSymbol = useWatchlistStore((state) => state.addSymbol);
  const markets = useMarketsStore((state) => state.markets);
  const setActiveMarket = useMarketsStore((state) => state.setActiveMarket);
  const fxRates = useMarketsStore((state) => state.fxRates);
  const marketClock = useMarketStore(selectMarketClock);

  const loadMarketPulse = useCallback(async (force = false) => {
    setRefreshingMarkets(true);
    try {
      // Fetch indices and cross-market tickers independently so fast endpoints
      // render immediately without waiting on slower international Yahoo sweeps.
      const idxPromise = fetchGlobalIndices(force)
        .then((idxData) => {
          if (idxData) setIndicesResp(idxData);
        })
        .catch(() => {});

      const leadersPromise = fetchCryptoLeaders(force)
        .then((leadersData) => {
          if (leadersData) setCryptoLeaders(leadersData);
        })
        .catch(() => {});

      const tickersPromise = fetchAllMarketsTickers(MARKET_CODES)
        .then((tickerData) => {
          if (tickerData.length > 0) setAllTickers(tickerData);
        })
        .catch(() => {});

      await Promise.allSettled([idxPromise, leadersPromise, tickersPromise]);
    } finally {
      setRefreshingMarkets(false);
    }
  }, []);

  useEffect(() => {
    void fetchPortfolio();
    void fetchOrders();
  }, [fetchPortfolio, fetchOrders]);

  useEffect(() => {
    void loadMarketPulse();
    const timer = setInterval(() => {
      if (!document.hidden) void loadMarketPulse();
    }, 60_000);
    const onVisible = () => {
      if (!document.hidden) void loadMarketPulse();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadMarketPulse]);

  useEffect(() => {
    let cancelled = false;
    setEquityLoading(true);
    apiFetch(`/portfolio/history?${HISTORY_PARAMS[timeRange]}`)
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setEquityHistory(null);
          return;
        }
        const data = await res.json();
        setEquityHistory({
          points: (data.points || []).map((p: { time: number; equity: number }) => ({
            time: p.time,
            equity: p.equity,
          })),
        });
      })
      .catch(() => {
        if (!cancelled) setEquityHistory(null);
      })
      .finally(() => {
        if (!cancelled) setEquityLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [timeRange]);

  useEffect(() => {
    if (equityLoading || equityHistory || timeRange === '1D') return;
    let cancelled = false;
    apiFetch(`/portfolio/history?${HISTORY_PARAMS['1D']}`)
      .then(async (res) => {
        if (cancelled || !res.ok) return;
        const data = await res.json();
        if (!cancelled && (data.points || []).length >= 2) setTimeRange('1D');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [equityLoading, equityHistory, timeRange]);

  const usdPerUnit = useCallback(
    (currency?: string) => {
      const code = (currency || 'USD').toUpperCase();
      const rate = fxRates[code];
      if (typeof rate === 'number' && rate > 0) return rate;
      return code === 'USD' ? 1 : NaN;
    },
    [fxRates],
  );

  const positionList = useMemo<Position[]>(() => {
    if (!positions) return [];
    if (positions instanceof Map) return [...positions.values()];
    return Object.values(positions) as Position[];
  }, [positions]);

  const assetList = useMemo(() => {
    const rows: Array<{
      asset: string;
      symbol: string;
      market: MarketCode;
      currency: string;
      total: string;
      available: string;
      currentPrice: string;
      avgPrice: string;
      unrealizedPnl: number;
      unrealizedPnlPercent: number;
      value: number;
      isCash: boolean;
    }> = [];

    const cash = brokerMetrics?.cash ?? 0;
    rows.push({
      asset: 'USD',
      symbol: 'USD',
      market: 'US',
      currency: 'USD',
      total: String(cash),
      available: String(cash),
      currentPrice: '1',
      avgPrice: '1',
      unrealizedPnl: 0,
      unrealizedPnlPercent: 0,
      value: cash,
      isCash: true,
    });

    for (const pos of positionList) {
      const qty = new Decimal(pos.quantity || 0);
      if (!qty.gt(0)) continue;
      const market = pos.market || marketCodeOfSymbol(pos.symbol, markets);
      const currency = (pos.currency || 'USD').toUpperCase();
      const fxRaw = usdPerUnit(currency);
      const fx = Number.isFinite(fxRaw) ? new Decimal(fxRaw) : new Decimal(0);
      const priceNative = new Decimal(pos.currentPrice || pos.avgEntryPrice || 0);
      const avgNative = new Decimal(pos.avgEntryPrice || 0);
      const valueUsd = pos.marketValueUsd
        ? new Decimal(pos.marketValueUsd)
        : qty.times(priceNative).times(fx);
      const pnlUsd = pos.unrealizedPnlUsd
        ? new Decimal(pos.unrealizedPnlUsd)
        : qty.times(priceNative.minus(avgNative)).times(fx);
      const costUsd = qty.times(avgNative).times(fx);
      const pnlPct = costUsd.gt(0) ? pnlUsd.div(costUsd).times(100) : new Decimal(0);

      rows.push({
        asset: pos.symbol,
        symbol: pos.symbol,
        market,
        currency,
        total: qty.toString(),
        available: qty.toString(),
        currentPrice: priceNative.toString(),
        avgPrice: avgNative.toString(),
        unrealizedPnl: pnlUsd.toNumber(),
        unrealizedPnlPercent: pnlPct.toNumber(),
        value: valueUsd.toNumber(),
        isCash: false,
      });
    }

    return rows;
  }, [brokerMetrics, positionList, markets, usdPerUnit]);

  const filteredAssets = useMemo(() => {
    const filtered = assetList.filter((a) =>
      a.asset.toLowerCase().includes(searchQuery.toLowerCase()),
    );

    return filtered.sort((a, b) => {
      let aVal: number;
      let bVal: number;
      switch (sortField) {
        case 'value':
          aVal = a.value;
          bVal = b.value;
          break;
        case 'balance':
          aVal = parseFloat(a.total);
          bVal = parseFloat(b.total);
          break;
        case 'pnl':
          aVal = a.unrealizedPnl;
          bVal = b.unrealizedPnl;
          break;
        case 'pnlPercent':
          aVal = a.unrealizedPnlPercent;
          bVal = b.unrealizedPnlPercent;
          break;
        default:
          aVal = a.value;
          bVal = b.value;
      }
      return sortOrder === 'desc' ? bVal - aVal : aVal - bVal;
    });
  }, [assetList, searchQuery, sortField, sortOrder]);

  const totals = useMemo(() => {
    const totalValue =
      brokerMetrics?.totalEquity ?? assetList.reduce((acc, asset) => acc + asset.value, 0);
    const availableBalance =
      brokerMetrics?.cash ?? (assetList.find((a) => a.isCash)?.value ?? 0);
    const buyingPower = brokerMetrics?.buyingPower ?? availableBalance;
    const positionValue = brokerMetrics?.positionValue ?? totalValue - availableBalance;
    const totalUnrealizedPnl =
      brokerMetrics?.unrealizedPnl ??
      assetList.reduce((acc, asset) => acc + asset.unrealizedPnl, 0);
    const totalRealizedPnl = brokerMetrics?.realizedPnl ?? 0;
    const totalPnl = totalRealizedPnl + totalUnrealizedPnl;
    const initialCapital = brokerMetrics?.initialCapital ?? 0;
    const roi =
      brokerMetrics?.totalPnlPct ??
      (initialCapital > 0 ? (totalPnl / initialCapital) * 100 : 0);
    const pnlPercent =
      totalValue > 0 && totalValue - totalPnl > 0
        ? (totalPnl / (totalValue - totalPnl)) * 100
        : 0;

    return {
      totalValue,
      totalUnrealizedPnl,
      totalRealizedPnl,
      totalPnl,
      pnlPercent,
      availableBalance,
      buyingPower,
      positionValue,
      roi,
    };
  }, [assetList, brokerMetrics]);

  // Exposure breakdown: USD Cash + per-market exposure (US / HK / JP / CN / CRYPTO)
  const marketExposure = useMemo(() => {
    const bucketColors: Record<string, string> = {
      CASH: '#64748b',
      US: '#3b82f6',
      HK: '#f59e0b',
      JP: '#8b5cf6',
      CN: '#ef4444',
      CRYPTO: '#f7931a',
    };
    const buckets: Record<string, number> = {
      CASH: Math.max(0, totals.availableBalance),
      US: 0,
      HK: 0,
      JP: 0,
      CN: 0,
      CRYPTO: 0,
    };
    for (const row of assetList) {
      if (row.isCash) continue;
      const code = MARKET_CODES.includes(row.market) ? row.market : 'US';
      buckets[code] = (buckets[code] ?? 0) + Math.max(0, row.value);
    }
    const items = [
      { key: 'CASH', label: t.assets.cashUsd, value: buckets.CASH ?? 0, color: bucketColors.CASH! },
      ...MARKET_CODES.map((code) => ({
        key: code,
        label: (t.assets.marketNames as Record<string, string>)[code] || code,
        value: buckets[code] ?? 0,
        color: bucketColors[code] || '#3b82f6',
      })),
    ];
    return items.filter((item) => item.key === 'CASH' || item.value > 0);
  }, [assetList, totals.availableBalance, t.assets]);

  const portfolioHistoryData = useMemo<number[]>(
    () => (equityHistory ? equityHistory.points.map((p) => p.equity) : []),
    [equityHistory],
  );
  const portfolioHistoryTimes = useMemo<number[]>(
    () => (equityHistory ? equityHistory.points.map((p) => p.time) : []),
    [equityHistory],
  );

  const tradingStats = useMemo(() => {
    const filledOrders = orders.filter((o) => o.status === 'filled');
    const openOrders = orders.filter((o) => ['pending', 'open', 'partial'].includes(o.status));
    const activeTriggers = triggers.filter((tr) => tr.enabled && tr.status === 'armed');
    const positionCount = positionList.filter((pos) => parseFloat(pos.quantity) > 0).length;

    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const volume24h = orders
      .filter((o) => o.fills.length > 0)
      .flatMap((o) => o.fills.map((f) => ({ fill: f, currency: o.currency })))
      .filter(({ fill }) => fill.time > oneDayAgo)
      .reduce((sum, { fill, currency }) => {
        const v = usdValue(parseFloat(fill.price) * parseFloat(fill.quantity), currency, fxRates);
        return sum + (Number.isFinite(v) ? v : 0);
      }, 0);

    const hasClosedTrades = performanceMetrics.closedTrades > 0;
    const winRate = hasClosedTrades ? performanceMetrics.winRate * 100 : null;
    const bestAsset = assetList
      .filter((a) => !a.isCash && a.unrealizedPnlPercent !== 0)
      .sort((a, b) => b.unrealizedPnlPercent - a.unrealizedPnlPercent)[0];

    return {
      positionCount,
      openOrderCount: openOrders.length,
      activeTriggerCount: activeTriggers.length,
      totalTrades: filledOrders.length,
      volume24h,
      winRate,
      bestAsset,
    };
  }, [orders, triggers, positionList, assetList, fxRates, performanceMetrics]);

  const recentActivity = useMemo(() => {
    const activities: Array<{
      type: 'trade' | 'order' | 'trigger';
      title: string;
      description: string;
      time: number;
      value?: string;
      isPositive?: boolean;
    }> = [];

    orders
      .filter((o) => o.status === 'filled')
      .slice(0, 5)
      .forEach((o) => {
        const value = o.fills.reduce(
          (sum, f) => sum + parseFloat(f.price) * parseFloat(f.quantity),
          0,
        );
        activities.push({
          type: 'trade',
          title: `${o.side.toUpperCase()} ${o.symbol.replace('USDT', '')}`,
          description: `${formatQtyClean(o.filledQty)} @ ${formatMoney(parseFloat(o.avgPrice || '0'), o.currency)}`,
          time: o.updatedAt,
          value: formatMoney(value, o.currency),
          isPositive: o.side === 'sell',
        });
      });

    executionLogs.slice(0, 3).forEach((log) => {
      activities.push({
        type: 'trigger',
        title: log.result === 'success' ? t.assets.triggerExecuted : t.assets.triggerFailed,
        description: log.reason || t.assets.automationDone,
        time: log.timestamp || Date.now(),
      });
    });

    return activities.sort((a, b) => b.time - a.time).slice(0, 6);
  }, [orders, executionLogs, t.assets]);

  // Group indices by market in canonical order (US / HK / JP / CN / CRYPTO).
  // If /api/market/indices is unavailable (e.g. older backend or offline sim),
  // gracefully fall back to top catalog tickers per market from allTickers.
  const indicesByMarket = useMemo(() => {
    const grouped: Record<string, MarketIndexQuote[]> = { US: [], HK: [], JP: [], CN: [], CRYPTO: [] };
    for (const item of indicesResp?.indices ?? []) {
      if (!grouped[item.market]) grouped[item.market] = [];
      grouped[item.market]!.push(item);
    }
    for (const code of MARKET_CODES) {
      const list = grouped[code] ?? [];
      const hasLivePrices = list.some((r) => r.price !== null);
      if (!hasLivePrices && allTickers.length > 0) {
        const marketTickers = allTickers
          .filter((tk) => (tk.market || marketCodeOfSymbol(tk.symbol, markets)) === code)
          .slice(0, 3);
        if (marketTickers.length > 0) {
          grouped[code] = marketTickers.map((tk) => ({
            symbol: tk.symbol,
            market: code,
            currency: tk.currency || 'USD',
            name_en: tk.symbol,
            name_zh: tk.symbol,
            proxy_symbol: tk.symbol,
            price: tk.price,
            prev_close: tk.openPrice,
            change: tk.priceChange,
            change_pct: tk.priceChangePercent,
            day_high: tk.high24h,
            day_low: tk.low24h,
            sparkline: [],
          }));
        }
      }
    }
    return grouped;
  }, [indicesResp, allTickers, markets]);

  // Resolve clock for a market from indices endpoint first, fallback to /api/markets
  const clockOf = useCallback(
    (code: string): MarketClockInfo | undefined => {
      return indicesResp?.clocks?.[code] ?? markets.find((m) => m.code === code)?.clock;
    },
    [indicesResp, markets],
  );

  const sessionLabel = useCallback(
    (clk?: MarketClockInfo): string => {
      if (clk?.is_24_7) return t.assets.session24x7;
      const session = clk?.session;
      if (session === 'open') return t.assets.sessionOpen;
      if (session === 'break') return t.assets.sessionBreak;
      if (session === 'pre') return t.assets.sessionPre;
      return t.assets.sessionClosed;
    },
    [t.assets],
  );

  // Cross-market breadth & top movers
  const breadthStats = useMemo(() => {
    const advancers = allTickers.filter((tk) => tk.priceChangePercent > 0).length;
    const decliners = allTickers.filter((tk) => tk.priceChangePercent < 0).length;
    const flat = allTickers.length - advancers - decliners;
    const total = Math.max(1, allTickers.length);
    const sorted = [...allTickers].sort((a, b) => b.priceChangePercent - a.priceChangePercent);
    const gainers = sorted.filter((tk) => tk.priceChangePercent > 0).slice(0, 3);
    const losers = [...sorted]
      .reverse()
      .filter((tk) => tk.priceChangePercent < 0)
      .slice(0, 3);
    return { advancers, decliners, flat, total, gainers, losers };
  }, [allTickers]);

  const handleTrade = (symbol: string) => {
    const code = marketCodeOfSymbol(symbol, markets);
    const currency = useMarketsStore.getState().currencyOf(symbol);
    setActiveMarket(code);
    addSymbol({ symbol, baseAsset: symbol, quoteAsset: currency });
    setSelectedSymbol(symbol);
    navigate('/trade');
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'desc' ? 'asc' : 'desc');
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
  };

  const formatTimeAgo = (timestamp: number) => {
    const diff = Date.now() - timestamp;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    if (days > 0) return `${days}d`;
    if (hours > 0) return `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return t.assets.justNow;
  };

  const handleRefreshAll = () => {
    void loadMarketPulse(true);
    void fetchPortfolio();
  };

  return (
    <div className={styles.container}>
      {isMobile && <MobileHeader title={t.nav.overview || 'Overview'} />}

      {/* Page Header & Global Session Strip */}
      <div className={styles.pageHeader}>
        <div className={styles.pageHeading}>
          <h1 className={styles.pageTitle}>{t.assets.title}</h1>
          <span className={styles.pageSubtitle}>{t.assets.subtitle}</span>
        </div>
        <div className={styles.pageHeaderRight}>
          <div className={styles.sessionRibbon}>
            {MARKET_CODES.map((code) => {
              const clk = clockOf(code);
              return (
                <StatusIndicator
                  key={code}
                  status={sessionToIndicatorStatus(clk?.session)}
                  label={`${code === 'CRYPTO' ? 'CRYPTO' : code} · ${sessionLabel(clk)}`}
                  className="!py-1 !px-2.5 !text-[11px]"
                />
              );
            })}
          </div>
          <button
            className={styles.refreshBtn}
            onClick={handleRefreshAll}
            disabled={refreshingMarkets}
          >
            <Icon name="refresh-cw" size="xs" />
            <span>{t.assets.refresh}</span>
          </button>
        </div>
      </div>

      {/* Hero Section - Portfolio Value & Returns */}
      <section className={styles.heroSection}>
        <div className={styles.heroMain}>
          <div className={styles.portfolioHeader}>
            <div className={styles.portfolioLabel}>
              <Icon name="briefcase" size="sm" />
              <span>{t.assets.portfolioValue}</span>
            </div>
            <div className={styles.accountBadge}>
              <span>ID: {account?.accountId || 'PTT-DEMO'}</span>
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
                    onClick={() => setTimeRange(range)}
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
          <button className={styles.primaryAction} onClick={() => navigate('/trade')}>
            <Icon name="activity" size="sm" />
            <span>{t.assets.actionTrade}</span>
          </button>
          <button className={styles.secondaryAction} onClick={() => navigate('/wallet')}>
            <Icon name="wallet" size="sm" />
            <span>{t.assets.actionDeposit}</span>
          </button>
          <button className={styles.tertiaryAction} onClick={() => navigate('/orders')}>
            <Icon name="layers" size="sm" />
            <span>{t.assets.actionOrders}</span>
          </button>
        </div>
      </section>

      {/* Global Broad-Market Indices across US / HK / JP / CN */}
      <section className={styles.marketSection}>
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>
            <Icon name="globe" size="sm" />
            {t.assets.globalMarketsPulse}
          </h2>
          <button className={styles.viewAllBtn} onClick={() => navigate('/markets')}>
            {t.assets.viewAllMarkets}
            <Icon name="chevron-right" size="xs" />
          </button>
        </div>

        <div className={styles.globalMarketsGrid}>
          {MARKET_CODES.map((code) => {
            const def = markets.find((m) => m.code === code);
            const clk = clockOf(code);
            const rows = indicesByMarket[code] ?? [];
            const fxRate = fxRates[def?.currency || 'USD'];
            const fxText =
              code === 'US' || code === 'CRYPTO' || !fxRate
                ? def?.exchange || ''
                : `1 USD ≈ ${(1 / fxRate).toFixed(2)} ${def?.currency}`;

            return (
              <SpotlightGlareCard
                key={code}
                glareOpacity={0.14}
                enableTilt={false}
                className={`${styles.marketGroupCard} !rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none`}
              >
                <div className={styles.marketGroupInner}>
                  <div className={styles.marketGroupHeader}>
                    <div>
                      <div className={styles.marketGroupTitleRow}>
                        <span className={styles.marketCodeBadge}>{code}</span>
                        <span className={styles.marketGroupName}>
                          {(t.assets.marketNames as Record<string, string>)[code] || def?.name || code}
                        </span>
                      </div>
                      <span className={styles.marketGroupExchange}>{fxText}</span>
                    </div>
                    <div className={styles.sessionBadge}>
                      <span className={`${styles.sessionDot} ${sessionDotClass(clk?.session)}`} />
                      <span>{sessionLabel(clk)}</span>
                    </div>
                  </div>

                  <div className={styles.indexList}>
                    {rows.length === 0 ? (
                      <div className={styles.indexEmpty}>
                        {refreshingMarkets ? t.common.loading : '—'}
                      </div>
                    ) : (
                      rows.map((idx) => {
                        const pct = idx.change_pct;
                        const up = (pct ?? 0) >= 0;
                        const name = locale === 'zh-CN' ? idx.name_zh : idx.name_en;
                        return (
                          <button
                            key={idx.symbol}
                            type="button"
                            className={styles.indexRow}
                            onClick={() => handleTrade(idx.proxy_symbol)}
                            title={`${t.assets.tradeProxy}: ${idx.proxy_symbol}`}
                          >
                            <div className={styles.indexMeta}>
                              <span className={styles.indexName}>{name}</span>
                              <span className={styles.indexSub}>
                                {idx.symbol === idx.proxy_symbol
                                  ? idx.symbol
                                  : `${idx.symbol} · ${idx.proxy_symbol}`}
                              </span>
                            </div>
                            <div className={styles.indexSpark}>
                              {idx.sparkline.length >= 2 && (
                                <Sparkline
                                  data={idx.sparkline}
                                  width={60}
                                  height={22}
                                  lineWidth={1.5}
                                />
                              )}
                            </div>
                            <div className={styles.indexNumbers}>
                              <span className={styles.indexPrice}>
                                {idx.price !== null
                                  ? formatPriceByDecimals(
                                      idx.price,
                                      code === 'JP' ? 0 : idx.price < 1 ? 4 : 2,
                                    )
                                  : '—'}
                              </span>
                              <span
                                className={`${styles.indexChange} ${pct !== null ? (up ? styles.positive : styles.negative) : ''}`}
                              >
                                {pct !== null ? formatPercent(pct) : '—'}
                              </span>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </SpotlightGlareCard>
            );
          })}
        </div>

        {/* Crypto Global Macro Strip (Total Market Cap / 24h Vol / BTC.D / Fear & Greed) */}
        {indicesResp?.crypto_macro && (
          <div className={styles.cryptoMacroBar}>
            <div className={styles.cryptoMacroBrand}>
              <span className={styles.cryptoMacroDot} />
              <span>{t.assets.cryptoMacro.title}</span>
            </div>
            <div className={styles.cryptoMacroItems}>
              {typeof indicesResp.crypto_macro.total_market_cap_usd === 'number' && (
                <div className={styles.cryptoMacroStat}>
                  <span className={styles.cryptoMacroLabel}>{t.assets.cryptoMacro.marketCap}</span>
                  <div className={styles.cryptoMacroValueRow}>
                    <span className={styles.cryptoMacroValue}>
                      {formatCompactUsd(indicesResp.crypto_macro.total_market_cap_usd)}
                    </span>
                    {typeof indicesResp.crypto_macro.market_cap_change_24h_pct === 'number' && (
                      <span
                        className={`${styles.cryptoMacroDelta} ${indicesResp.crypto_macro.market_cap_change_24h_pct >= 0 ? styles.positive : styles.negative}`}
                      >
                        {formatPercent(indicesResp.crypto_macro.market_cap_change_24h_pct)}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {typeof indicesResp.crypto_macro.total_volume_24h_usd === 'number' && (
                <div className={styles.cryptoMacroStat}>
                  <span className={styles.cryptoMacroLabel}>{t.assets.cryptoMacro.volume24h}</span>
                  <span className={styles.cryptoMacroValue}>
                    {formatCompactUsd(indicesResp.crypto_macro.total_volume_24h_usd)}
                  </span>
                </div>
              )}

              {typeof indicesResp.crypto_macro.btc_dominance === 'number' && (
                <div className={styles.cryptoMacroStat}>
                  <span className={styles.cryptoMacroLabel}>{t.assets.cryptoMacro.btcDom}</span>
                  <span className={styles.cryptoMacroValue}>
                    {indicesResp.crypto_macro.btc_dominance.toFixed(1)}%
                    {typeof indicesResp.crypto_macro.eth_dominance === 'number' && (
                      <span className={styles.cryptoMacroSub}>
                        · ETH {indicesResp.crypto_macro.eth_dominance.toFixed(1)}%
                      </span>
                    )}
                  </span>
                  <div className={styles.macroMeterTrack}>
                    <div
                      className={styles.macroMeterBtc}
                      style={{ width: `${Math.min(100, Math.max(0, indicesResp.crypto_macro.btc_dominance))}%` }}
                    />
                    {typeof indicesResp.crypto_macro.eth_dominance === 'number' && (
                      <div
                        className={styles.macroMeterEth}
                        style={{ width: `${Math.min(100, Math.max(0, indicesResp.crypto_macro.eth_dominance))}%` }}
                      />
                    )}
                  </div>
                </div>
              )}

              {typeof indicesResp.crypto_macro.fear_greed_value === 'number' && (
                <div className={styles.cryptoMacroStat}>
                  <span className={styles.cryptoMacroLabel}>{t.assets.cryptoMacro.fearGreed}</span>
                  <span
                    className={`${styles.cryptoMacroValue} ${styles.fearGreedValue} ${
                      indicesResp.crypto_macro.fear_greed_value <= 30
                        ? styles.negative
                        : indicesResp.crypto_macro.fear_greed_value >= 60
                          ? styles.positive
                          : ''
                    }`}
                  >
                    {indicesResp.crypto_macro.fear_greed_value > 0
                      ? <AnimatedCounter target={indicesResp.crypto_macro.fear_greed_value} duration={650} />
                      : '0'}
                    {indicesResp.crypto_macro.fear_greed_label
                      ? ` · ${indicesResp.crypto_macro.fear_greed_label}`
                      : ''}
                  </span>
                  <div className={styles.macroMeterTrack}>
                    <div
                      className={`${styles.macroMeterFng} ${
                        indicesResp.crypto_macro.fear_greed_value <= 30
                          ? styles.fngFear
                          : indicesResp.crypto_macro.fear_greed_value >= 60
                            ? styles.fngGreed
                            : styles.fngNeutral
                      }`}
                      style={{ width: `${Math.min(100, Math.max(0, indicesResp.crypto_macro.fear_greed_value))}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Crypto Market Cap Leaderboard (CoinGecko with live Coinbase catalog fallback) */}
        {(() => {
          const leadersList = cryptoLeaders?.leaders?.length
            ? cryptoLeaders.leaders.slice(0, 8)
            : allTickers
                .filter((tk) => tk.market === 'CRYPTO')
                .sort((a, b) => b.quoteVolume24h - a.quoteVolume24h)
                .slice(0, 8)
                .map((tk, i) => ({
                  id: tk.symbol.toLowerCase(),
                  symbol: tk.symbol.replace(/-(USD|USDT|USDC)$/i, ''),
                  pair: tk.symbol,
                  name: tk.symbol,
                  rank: i + 1,
                  price: tk.price,
                  market_cap: 0,
                  volume_24h: tk.quoteVolume24h,
                  high_24h: tk.high24h,
                  low_24h: tk.low24h,
                  change_24h_pct: tk.priceChangePercent,
                  change_7d_pct: tk.priceChangePercent,
                  sparkline_7d: [],
                }));
          if (leadersList.length === 0) return null;
          return (
          <div className={styles.cryptoLeadersCard}>
            <div className={styles.cryptoLeadersHeader}>
              <div className={styles.cryptoMacroBrand}>
                <Icon name="activity" size="xs" />
                <span>{t.assets.cryptoMacro.leadersTitle}</span>
              </div>
              <button
                type="button"
                className={styles.viewAllBtn}
                onClick={() => navigate('/markets')}
              >
                {t.assets.viewAllMarkets}
                <Icon name="chevron-right" size="xs" />
              </button>
            </div>
            <div className={styles.cryptoLeadersTableWrap}>
              <table className={styles.cryptoLeadersTable}>
                <thead>
                  <tr>
                    <th>{t.assets.cryptoMacro.rank}</th>
                    <th>{t.assets.cryptoMacro.coin}</th>
                    <th className={styles.numericCol}>{t.assets.colPrice}</th>
                    <th className={styles.numericCol}>{t.assets.cryptoMacro.change24h}</th>
                    <th className={styles.numericCol}>{t.assets.cryptoMacro.change7d}</th>
                    <th className={styles.numericCol}>{t.assets.volume24h}</th>
                    <th className={styles.numericCol}>{t.assets.cryptoMacro.marketCap}</th>
                    <th className={styles.centerCol}>{t.assets.cryptoMacro.trend7d}</th>
                    <th className={styles.rightCol}>{t.assets.cryptoMacro.tradeBtn}</th>
                  </tr>
                </thead>
                <tbody>
                  {leadersList.map((coin) => {
                    const up24 = coin.change_24h_pct >= 0;
                    const up7d = coin.change_7d_pct >= 0;
                    return (
                      <tr
                        key={coin.pair}
                        className={styles.cryptoLeaderRow}
                        onClick={() => handleTrade(coin.pair)}
                      >
                        <td className={styles.rankCell}>{coin.rank}</td>
                        <td>
                          <div className={styles.leaderCoinCell}>
                            <span className={styles.leaderSymbol}>{coin.symbol}</span>
                            <span className={styles.leaderName}>{coin.name}</span>
                          </div>
                        </td>
                        <td className={styles.numericCell}>
                          {formatMoney(coin.price, 'USD', {
                            decimals: priceDecimalsFor(coin.price, 'USD', true),
                          })}
                        </td>
                        <td className={`${styles.numericCell} ${up24 ? styles.positive : styles.negative}`}>
                          {formatPercent(coin.change_24h_pct)}
                        </td>
                        <td className={`${styles.numericCell} ${up7d ? styles.positive : styles.negative}`}>
                          {formatPercent(coin.change_7d_pct)}
                        </td>
                        <td className={styles.numericCell}>
                          {formatCompactUsd(coin.volume_24h)}
                        </td>
                        <td className={styles.numericCell}>
                          {coin.market_cap > 0 ? formatCompactUsd(coin.market_cap) : '—'}
                        </td>
                        <td className={styles.centerCell}>
                          {coin.sparkline_7d.length >= 2 && (
                            <Sparkline
                              data={coin.sparkline_7d}
                              width={72}
                              height={22}
                              lineWidth={1.5}
                            />
                          )}
                        </td>
                        <td className={styles.rightCell}>
                          <button
                            type="button"
                            className={styles.tradeBtnSmall}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleTrade(coin.pair);
                            }}
                          >
                            {t.assets.btnTrade}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          );
        })()}

        {/* Cross-Market Breadth & Top Movers */}
        {allTickers.length > 0 && (
          <div className={styles.breadthSection}>
            <div className={styles.breadthSummary}>
              <span className={styles.moversLabel}>{t.assets.marketBreadthTitle}</span>
              <div className={styles.breadthCounts}>
                <span className={styles.positive}>
                  {t.assets.advancers}:{' '}
                  {breadthStats.advancers > 0 ? <AnimatedCounter target={breadthStats.advancers} duration={600} /> : 0}
                </span>
                <span className={styles.negative}>
                  {t.assets.decliners}:{' '}
                  {breadthStats.decliners > 0 ? <AnimatedCounter target={breadthStats.decliners} duration={600} /> : 0}
                </span>
                <span>
                  {t.assets.flat}:{' '}
                  {breadthStats.flat > 0 ? <AnimatedCounter target={breadthStats.flat} duration={600} /> : 0}
                </span>
              </div>
              <div className={styles.breadthBarTrack}>
                <div
                  className={styles.breadthUp}
                  style={{ width: `${(breadthStats.advancers / breadthStats.total) * 100}%` }}
                />
                <div
                  className={styles.breadthFlat}
                  style={{ width: `${(breadthStats.flat / breadthStats.total) * 100}%` }}
                />
                <div
                  className={styles.breadthDown}
                  style={{ width: `${(breadthStats.decliners / breadthStats.total) * 100}%` }}
                />
              </div>
            </div>

            <div className={styles.moversWrap}>
              <div className={styles.moversGroup}>
                <span className={styles.moversLabel}>{t.assets.topGainers}</span>
                <div className={styles.moversChips}>
                  {breadthStats.gainers.map((tk) => (
                    <button
                      key={tk.symbol}
                      type="button"
                      className={styles.moverChip}
                      onClick={() => handleTrade(tk.symbol)}
                    >
                      <span className={styles.moverSymbol}>{tk.symbol}</span>
                      <span className={styles.moverPrice}>
                        {formatMoney(tk.price, tk.currency, {
                          decimals: priceDecimalsFor(tk.price, tk.currency, tk.market === 'CRYPTO'),
                        })}
                      </span>
                      <span className={`${styles.moverPct} ${styles.positive}`}>
                        {formatPercent(tk.priceChangePercent)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.moversGroup}>
                <span className={styles.moversLabel}>{t.assets.topLosers}</span>
                <div className={styles.moversChips}>
                  {breadthStats.losers.map((tk) => (
                    <button
                      key={tk.symbol}
                      type="button"
                      className={styles.moverChip}
                      onClick={() => handleTrade(tk.symbol)}
                    >
                      <span className={styles.moverSymbol}>{tk.symbol}</span>
                      <span className={styles.moverPrice}>
                        {formatMoney(tk.price, tk.currency, {
                          decimals: priceDecimalsFor(tk.price, tk.currency, tk.market === 'CRYPTO'),
                        })}
                      </span>
                      <span className={`${styles.moverPct} ${styles.negative}`}>
                        {formatPercent(tk.priceChangePercent)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Quick Stats */}
      <section className={styles.statsSection}>
        <div className={styles.statsGrid}>
          <StatCard
            label={t.assets.openPositions}
            value={tradingStats.positionCount}
            icon="briefcase"
            color="blue"
            onClick={() => navigate('/trade')}
          />
          <StatCard
            label={t.assets.openOrders}
            value={tradingStats.openOrderCount}
            icon="list"
            color="orange"
            onClick={() => navigate('/orders')}
          />
          <StatCard
            label={t.assets.activeTriggers}
            value={tradingStats.activeTriggerCount}
            icon="zap"
            color="purple"
            onClick={() => navigate('/orders')}
          />
          <StatCard
            label={t.assets.volume24h}
            value={formatCompactUsd(tradingStats.volume24h)}
            icon="bar-chart-2"
            color="green"
          />
          <StatCard
            label={t.assets.totalTrades}
            value={tradingStats.totalTrades}
            icon="repeat"
            color="blue"
          />
          <StatCard
            label={t.assets.winRate}
            value={tradingStats.winRate === null ? '—' : `${tradingStats.winRate.toFixed(0)}%`}
            subValue={
              tradingStats.winRate === null
                ? t.assets.noClosedTrades
                : tradingStats.winRate >= 50
                  ? t.assets.aboveAverage
                  : t.assets.belowAverage
            }
            icon="target"
            color={
              tradingStats.winRate === null
                ? 'blue'
                : tradingStats.winRate >= 50
                  ? 'green'
                  : 'red'
            }
          />
        </div>
      </section>

      {/* Main Content Grid */}
      <div className={styles.mainGrid}>
        {/* Asset Holdings */}
        <section className={styles.assetsSection}>
          <div className={styles.sectionHeader}>
            <h2 className={styles.sectionTitle}>
              <Icon name="wallet" size="sm" />
              {t.assets.assetHoldings}
            </h2>
            <div className={styles.tableControls}>
              <div className={styles.searchBox}>
                <Icon name="search" size="xs" />
                <input
                  type="text"
                  placeholder={t.assets.searchAssets}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className={styles.tableWrapper}>
            <table className={styles.assetTable}>
              <thead>
                <tr>
                  <th>{t.assets.colAsset}</th>
                  <th className={styles.sortable} onClick={() => handleSort('balance')}>
                    {t.assets.colBalance}
                    {sortField === 'balance' && (
                      <Icon name={sortOrder === 'desc' ? 'chevron-down' : 'chevron-up'} size="xs" />
                    )}
                  </th>
                  <th className={styles.sortable} onClick={() => handleSort('value')}>
                    {t.assets.colValueUsd}
                    {sortField === 'value' && (
                      <Icon name={sortOrder === 'desc' ? 'chevron-down' : 'chevron-up'} size="xs" />
                    )}
                  </th>
                  <th>{t.assets.colPrice}</th>
                  <th className={styles.sortable} onClick={() => handleSort('pnl')}>
                    {t.assets.colPnl}
                    {sortField === 'pnl' && (
                      <Icon name={sortOrder === 'desc' ? 'chevron-down' : 'chevron-up'} size="xs" />
                    )}
                  </th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filteredAssets.length === 0 ? (
                  <tr>
                    <td colSpan={6}>
                      <EmptyState
                        icon="layers"
                        title={searchQuery ? t.markets.emptySearch : (t.wallet?.noAssets || 'No holdings yet')}
                        actionLabel={t.assets.startTrading}
                        onAction={() => navigate('/trade')}
                        className="!py-8"
                      />
                    </td>
                  </tr>
                ) : filteredAssets.map((asset) => {
                  const allocation =
                    totals.totalValue > 0 ? (asset.value / totals.totalValue) * 100 : 0;

                  return (
                    <tr key={asset.symbol}>
                      <td>
                        <div className={styles.assetCell}>
                          <div className={styles.assetIcon}>{asset.asset[0]}</div>
                          <div className={styles.assetInfo}>
                            <span className={styles.assetSymbol}>
                              {asset.asset}
                              {!asset.isCash && (
                                <span className={styles.marketBadgeInline}>{asset.market}</span>
                              )}
                            </span>
                            <span className={styles.assetAlloc}>
                              {allocation.toFixed(1)}% {t.assets.ofPortfolio}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className={styles.numericCell}>
                        <span className={styles.balanceValue}>
                          {asset.isCash ? parseFloat(asset.total).toFixed(2) : formatQtyClean(asset.total)}
                        </span>
                      </td>
                      <td className={styles.numericCell}>
                        <span className={styles.valueAmount}>{usd(asset.value)}</span>
                      </td>
                      <td className={styles.numericCell}>
                        {asset.isCash ? (
                          '—'
                        ) : (
                          <span className={styles.priceValue}>
                            {formatMoney(parseFloat(asset.currentPrice), asset.currency, {
                              decimals: priceDecimalsFor(
                                parseFloat(asset.currentPrice),
                                asset.currency,
                                asset.market === 'CRYPTO',
                              ),
                            })}
                          </span>
                        )}
                      </td>
                      <td className={styles.numericCell}>
                        {asset.unrealizedPnl !== 0 ? (
                          <div
                            className={`${styles.pnlCell} ${asset.unrealizedPnl >= 0 ? styles.positive : styles.negative}`}
                          >
                            <span>{usdSigned(asset.unrealizedPnl)}</span>
                            <span className={styles.pnlPercent}>
                              {formatPercent(asset.unrealizedPnlPercent)}
                            </span>
                          </div>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        {!asset.isCash && (
                          <button
                            className={styles.tradeBtn}
                            onClick={() => handleTrade(asset.symbol)}
                          >
                            {t.assets.btnTrade}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* Side Panel */}
        <aside className={styles.sidePanel}>
          {/* Market Exposure Breakdown */}
          <SpotlightGlareCard
            glareOpacity={0.12}
            enableTilt={false}
            className="!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none"
          >
          <div className={styles.allocationCard} style={{ border: 'none', background: 'transparent' }}>
            <h3 className={styles.cardTitle}>{t.assets.marketAllocation}</h3>
            <div className={styles.allocationList}>
              {marketExposure.map((item) => {
                const ratio =
                  totals.totalValue > 0 ? Math.min(100, (item.value / totals.totalValue) * 100) : 0;
                return (
                  <div key={item.key} className={styles.allocItem}>
                    <div className={styles.allocHeader}>
                      <span className={styles.allocBullet} style={{ backgroundColor: item.color }} />
                      <span className={styles.allocSymbol}>{item.label}</span>
                      <span className={styles.allocPercent}>
                        {usd(item.value)} ({ratio.toFixed(1)}%)
                      </span>
                    </div>
                    <div className={styles.allocBar}>
                      <div
                        className={styles.allocBarFill}
                        style={{ width: `${ratio}%`, backgroundColor: item.color }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          </SpotlightGlareCard>

          {/* Top Allocations */}
          <SpotlightGlareCard
            glareOpacity={0.12}
            enableTilt={false}
            className="!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none"
          >
          <div className={styles.allocationCard} style={{ border: 'none', background: 'transparent' }}>
            <h3 className={styles.cardTitle}>{t.assets.portfolioAllocation}</h3>
            <div className={styles.allocationList}>
              {assetList.slice(0, 5).map((asset, i) => {
                const ratio =
                  totals.totalValue > 0 ? Math.min(100, (asset.value / totals.totalValue) * 100) : 0;
                const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#8b5cf6', '#ef4444'];
                return (
                  <div key={asset.asset} className={styles.allocItem}>
                    <div className={styles.allocHeader}>
                      <span
                        className={styles.allocBullet}
                        style={{ backgroundColor: colors[i % colors.length] }}
                      />
                      <span className={styles.allocSymbol}>{asset.asset}</span>
                      <span className={styles.allocPercent}>{ratio.toFixed(1)}%</span>
                    </div>
                    <div className={styles.allocBar}>
                      <div
                        className={styles.allocBarFill}
                        style={{
                          width: `${ratio}%`,
                          backgroundColor: colors[i % colors.length],
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          </SpotlightGlareCard>

          {/* Recent Activity */}
          <div className={styles.activityCard}>
            <div className={styles.activityHeader}>
              <h3 className={styles.cardTitle}>{t.assets.recentActivity}</h3>
              <button className={styles.viewAllBtn} onClick={() => navigate('/orders')}>
                {t.assets.viewAll}
                <Icon name="chevron-right" size="xs" />
              </button>
            </div>
            <div className={styles.activityList}>
              {recentActivity.length > 0 ? (
                recentActivity.map((activity, i) => (
                  <ActivityItem
                    key={i}
                    type={activity.type}
                    title={activity.title}
                    description={activity.description}
                    time={formatTimeAgo(activity.time)}
                    value={activity.value}
                    isPositive={activity.isPositive}
                  />
                ))
              ) : (
                <EmptyState
                  icon="clock"
                  title={t.assets.noRecentActivity}
                  actionLabel={t.assets.startTrading}
                  onAction={() => navigate('/trade')}
                  className="!py-6"
                />
              )}
            </div>
          </div>

          {/* Best Performer */}
          {tradingStats.bestAsset && (
            <div className={styles.performerCard}>
              <h3 className={styles.cardTitle}>{t.assets.topPerformer}</h3>
              <div className={styles.performerContent}>
                <div className={styles.performerIcon}>{tradingStats.bestAsset.asset[0]}</div>
                <div className={styles.performerInfo}>
                  <span className={styles.performerSymbol}>{tradingStats.bestAsset.asset}</span>
                  <span
                    className={`${styles.performerPnl} ${tradingStats.bestAsset.unrealizedPnlPercent >= 0 ? styles.positive : styles.negative}`}
                  >
                    {formatPercent(tradingStats.bestAsset.unrealizedPnlPercent)}
                  </span>
                </div>
                <button
                  className={styles.performerTradeBtn}
                  onClick={() => handleTrade(tradingStats.bestAsset!.asset)}
                >
                  {t.assets.btnTrade}
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
