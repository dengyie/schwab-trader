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
import { Icon } from '../components/Icon';
import { StatusIndicator, type StatusType } from '../components/awesome-ui/StatusIndicator';
import {
  OverviewHeroCard,
  GlobalIndicesSection,
  HoldingsBreakdownSection,
  formatQtyClean,
  type TimeRange,
  type SortField,
  type SortOrder,
} from '../components/Overview';
import { formatMoney, usdValue } from '../utils/money';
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

export { chartTimeLabels } from '../components/Overview';

/** Venue equity curve (Alpaca + virtual merged portfolio history). */
type EquityHistory = { points: { time: number; equity: number }[] };

const HISTORY_PARAMS: Record<TimeRange, string> = {
  '1D': 'period=1D&timeframe=5Min',
  '7D': 'period=1W&timeframe=1D',
  '30D': 'period=1M&timeframe=1D',
  'ALL': 'period=ALL&timeframe=1D',
};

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
      <OverviewHeroCard
        accountId={account?.accountId}
        totals={totals}
        tradingStats={tradingStats}
        performanceMetrics={performanceMetrics}
        portfolioHistoryData={portfolioHistoryData}
        portfolioHistoryTimes={portfolioHistoryTimes}
        equityLoading={equityLoading}
        timeRange={timeRange}
        onTimeRangeChange={setTimeRange}
        marketClock={marketClock}
        onNavigate={navigate}
      />

      {/* Global Broad-Market Indices across US / HK / JP / CN / CRYPTO */}
      <GlobalIndicesSection
        markets={markets}
        clockOf={clockOf}
        sessionLabel={sessionLabel}
        fxRates={fxRates}
        indicesByMarket={indicesByMarket}
        indicesResp={indicesResp}
        cryptoLeaders={cryptoLeaders}
        allTickers={allTickers}
        refreshingMarkets={refreshingMarkets}
        breadthStats={breadthStats}
        onTrade={handleTrade}
        onViewAllMarkets={() => navigate('/markets')}
      />

      {/* Quick Stats + Asset Holdings + Allocations + Recent Activity */}
      <HoldingsBreakdownSection
        totals={totals}
        tradingStats={tradingStats}
        assetList={assetList}
        filteredAssets={filteredAssets}
        marketExposure={marketExposure}
        recentActivity={recentActivity}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        sortField={sortField}
        sortOrder={sortOrder}
        onSort={handleSort}
        formatTimeAgo={formatTimeAgo}
        onTrade={handleTrade}
        onNavigate={navigate}
      />
    </div>
  );
}
