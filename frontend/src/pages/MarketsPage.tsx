import { useState, useMemo, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n';
import { Sparkline } from '../components/Chart';
import { Icon, IconName } from '../components/Icon';
import { SpotlightGlareCard } from '../components/awesome-ui/SpotlightGlareCard';
import { EmptyState } from '../components/awesome-ui/EmptyState';
import { AnimatedCounter } from '../components/awesome-ui/AnimatedCounter';
import { StatusIndicator } from '../components/awesome-ui/StatusIndicator';
import { currencySymbol, formatMoney, priceDecimalsFor, usdValue } from '../utils/money';
import { marketCodeOfSymbol, useMarketsStore } from '../store/marketsStore';
import { useWatchlistStore } from '../store/watchlistStore';
import { useInViewOnce } from '../hooks/useInViewOnce';
import { useIsMobile } from '../hooks/useMediaQuery';
import { MobileMarketsPage } from './mobile';
import {
  fetchAllMarketsTickers,
  fetchSparkline,
  deriveIndicators,
  formatVolume,
  parseSymbol,
  type MarketTicker,
  type MarketSparkline,
  type MarketIndicators,
} from '../services/marketDataService';
import styles from './MarketsPage.module.css';

interface MarketData {
  symbol: string;
  ticker: MarketTicker | null;
  sparkline: MarketSparkline | null;
  indicators: MarketIndicators | null;
}

/** 行级迷你图：进入视口才拉数据（useInViewOnce），拉过的行不再请求。 */
function LazySparkline({
  symbol,
  loaded,
  onEnrich,
  height,
  width,
  color,
  placeholderClass,
}: {
  symbol: string;
  loaded: MarketSparkline | null;
  onEnrich: (symbol: string) => void;
  height: number;
  width: number;
  color: string;
  placeholderClass: string;
}) {
  const ref = useInViewOnce<HTMLDivElement>(() => { if (!loaded) onEnrich(symbol); });
  if (loaded) {
    return (
      <Sparkline data={loaded.prices} height={height} width={width} lineWidth={1.5} color={color} />
    );
  }
  return <div ref={ref} className={placeholderClass} />;
}

export function MarketsPage() {
  const isMobile = useIsMobile();

  const { t: _t } = useI18n();
  const navigate = useNavigate();
  const [markets, setMarkets] = useState<MarketData[]>([]);
  const [_loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [category, setCategory] = useState('All');
  // 全市场聚合页：'ALL' = 四市场混排；其余值 = 单市场页签（US/HK/JP/CN）。
  const [marketScope, setMarketScope] = useState<'ALL' | string>('ALL');
  const [viewMode, setViewMode] = useState<'table' | 'grid'>('table');
  const [sortField, setSortField] = useState<keyof MarketTicker>('quoteVolume24h');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  const { favorites, toggleFavorite, addSymbol, setSelectedSymbol } = useWatchlistStore();
  const marketDefs = useMarketsStore((s) => s.markets);
  const setActiveMarket = useMarketsStore((s) => s.setActiveMarket);
  const fxRates = useMarketsStore((s) => s.fxRates);

  const loadData = useCallback(async (isInitial = false) => {
    try {
      const tickers = await fetchAllMarketsTickers();
      const initialMarkets: MarketData[] = tickers.map(t => ({
        symbol: t.symbol,
        ticker: t,
        sparkline: null,
        indicators: null,
      }));

      // Preserve existing sparklines and indicators when refreshing
      setMarkets(prev => {
        if (prev.length === 0) return initialMarkets;
        return initialMarkets.map(m => {
          const existing = prev.find(p => p.symbol === m.symbol);
          return {
            ...m,
            sparkline: existing?.sparkline ?? null,
            indicators: existing?.indicators ?? null,
          };
        });
      });
      setLoading(false);
    } catch (err) {
      console.error('Market load error:', err);
    }
  }, []);

  // 迷你图/指标按需富化：行进入视口才拉 /market/bars（30 个盲拉改成
  // 只拉看得见的行），指标从同一份 bars 客户端推导。
  const enrichRow = useCallback((symbol: string) => {
    fetchSparkline(symbol).then(s => {
      setMarkets(prev => prev.map(m => m.symbol === symbol
        ? { ...m, sparkline: s, indicators: s ? deriveIndicators(symbol, s.prices) : m.indicators }
        : m));
    });
  }, []);

  useEffect(() => {
    loadData(true);
    // 后台标签页不轮询：行情页离开视线后 60s 一次的四市场聚合纯属空转，
    // 回到前台立即刷一次再恢复节奏。
    const timer = setInterval(() => { if (!document.hidden) void loadData(false); }, 60000);
    const onVisible = () => { if (!document.hidden) void loadData(false); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadData]);

  const filteredMarkets = useMemo(() => {
    // Market scope first: 'ALL' keeps the aggregation, otherwise single market.
    let filtered = markets.filter(m => marketScope === 'ALL' || m.ticker?.market === marketScope);

    // Then filter by search term
    filtered = filtered.filter(m => {
      const matchesSearch = m.symbol.toLowerCase().includes(searchTerm.toLowerCase());
      return matchesSearch && m.ticker;
    });

    const volumeUsdOf = (tk: MarketTicker | undefined | null): number => {
      if (!tk) return 0;
      const v = usdValue(tk.quoteVolume24h, tk.currency, fxRates);
      return Number.isFinite(v) ? v : tk.quoteVolume24h;
    };

    // Apply category filter
    switch (category) {
      case 'Favorites':
        filtered = filtered.filter(m => favorites.includes(m.symbol));
        break;
      case 'Gainers':
        filtered = filtered.filter(m => (m.ticker?.priceChangePercent ?? 0) > 0);
        break;
      case 'Losers':
        filtered = filtered.filter(m => (m.ticker?.priceChangePercent ?? 0) < 0);
        break;
      case 'High Volume':
        // Top quintile by FX-normalized USD quote volume, never fewer than five.
        const sortedByVol = [...filtered].sort((a, b) => 
          volumeUsdOf(b.ticker) - volumeUsdOf(a.ticker)
        );
        const topCount = Math.max(Math.min(5, sortedByVol.length), Math.floor(sortedByVol.length * 0.2));
        const topSymbols = new Set(sortedByVol.slice(0, topCount).map(m => m.symbol));
        filtered = filtered.filter(m => topSymbols.has(m.symbol));
        break;
      case 'Volatile':
        // Show assets with >5% absolute change
        filtered = filtered.filter(m => Math.abs(m.ticker?.priceChangePercent ?? 0) >= 5);
        break;
      default: // 'All'
        break;
    }

    // Sort
    return filtered.sort((a, b) => {
      if (!a.ticker || !b.ticker) return 0;
      const vA = sortField === 'quoteVolume24h' ? volumeUsdOf(a.ticker) : (a.ticker[sortField] as number);
      const vB = sortField === 'quoteVolume24h' ? volumeUsdOf(b.ticker) : (b.ticker[sortField] as number);
      return sortOrder === 'desc' ? vB - vA : vA - vB;
    });
  }, [markets, searchTerm, category, favorites, sortField, sortOrder, marketScope, fxRates]);

  const stats = useMemo(() => {
    const volumeUsdOf = (tk: MarketTicker | undefined | null): number => {
      if (!tk) return 0;
      const v = usdValue(tk.quoteVolume24h, tk.currency, fxRates);
      return Number.isFinite(v) ? v : 0;
    };
    const active = markets.filter(m => m.ticker);
    const gainers = active.filter(m => (m.ticker?.priceChangePercent ?? 0) > 0);
    const losers = active.filter(m => (m.ticker?.priceChangePercent ?? 0) < 0);
    const neutral = active.length - gainers.length - losers.length;
    const volatile = active.filter(m => Math.abs(m.ticker?.priceChangePercent ?? 0) >= 5);
    const totalVol = active.reduce((acc, m) => acc + volumeUsdOf(m.ticker), 0);
    const avgChange = active.length > 0 
      ? active.reduce((acc, m) => acc + (m.ticker?.priceChangePercent ?? 0), 0) / active.length 
      : 0;
    
    // High volume count: same top-quintile rule as the 'High Volume' filter.
    const highVolCount = active.length > 0
      ? Math.max(Math.min(5, active.length), Math.floor(active.length * 0.2))
      : 0;
    
    // Find top gainer
    const topGainer = active.length > 0 ? active.reduce((best, current) => {
      if (!best?.ticker) return current;
      if (!current?.ticker) return best;
      return current.ticker.priceChangePercent > best.ticker.priceChangePercent ? current : best;
    }, active[0]) : null;
    
    // Find volume leader
    const volumeLeader = active.length > 0 ? active.reduce((best, current) => {
      if (!best?.ticker) return current;
      if (!current?.ticker) return best;
      return volumeUsdOf(current.ticker) > volumeUsdOf(best.ticker) ? current : best;
    }, active[0]) : null;
    
    return { 
      up: gainers.length, 
      down: losers.length, 
      neutral, 
      volatileCount: volatile.length,
      highVolCount,
      totalVol, 
      avgChange, 
      topGainer, 
      volumeLeader, 
      totalPairs: active.length 
    };
  }, [markets, fxRates]);

  const handleSelect = (symbol: string) => {
    const { base, quote } = parseSymbol(symbol);
    setActiveMarket(marketCodeOfSymbol(symbol, marketDefs));
    addSymbol({ symbol, baseAsset: base, quoteAsset: quote });
    setSelectedSymbol(symbol);
    navigate('/trade');
  };

  const handleSort = (field: keyof MarketTicker) => {
    if (sortField === field) setSortOrder(sortOrder === 'desc' ? 'asc' : 'desc');
    else { setSortField(field); setSortOrder('desc'); }
  };

  // Branch only after every hook above has run. Returning the mobile layout
  // earlier changed the hook count when the viewport crossed the breakpoint
  // (React error #310: "rendered more hooks than during the previous render").
  if (isMobile) {
    return <MobileMarketsPage />;
  }

  return (
    <div className={styles.container}>
      {/* Header Intelligence Dashboard */}
      <div className={styles.dashboard}>
        {/* Card 1: Market Sentiment */}
        <SpotlightGlareCard
          glareOpacity={0.14}
          enableTilt={false}
          className="!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none"
        >
        <div className={styles.statCard} style={{ border: 'none', background: 'transparent' }}>
          <div className={styles.statHeader}>
            <span className={styles.statLabel}>Market Sentiment</span>
            <span className={`${styles.sentimentBadge} ${stats.avgChange >= 0 ? styles.bullish : styles.bearish}`}>
              {stats.avgChange >= 0 ? 'BULLISH' : 'BEARISH'}
            </span>
          </div>
          <div className={styles.breadthBar}>
            <div className={styles.breadthUp} style={{ width: `${(stats.up / (stats.totalPairs || 1)) * 100}%` }} />
          </div>
          <div className={styles.breadthLegend}>
            <div className={styles.legendItem}>
              <span className={styles.legendDot} style={{ background: 'var(--color-price-up)' }} />
              <span className={styles.legendValue}>
                {stats.up > 0 ? <AnimatedCounter target={stats.up} duration={600} /> : 0}
              </span>
              <span className={styles.legendLabel}>Gainers</span>
            </div>
            <div className={styles.legendItem}>
              <span className={styles.legendDot} style={{ background: 'var(--text-tertiary)' }} />
              <span className={styles.legendValue}>
                {stats.neutral > 0 ? <AnimatedCounter target={stats.neutral} duration={600} /> : 0}
              </span>
              <span className={styles.legendLabel}>Neutral</span>
            </div>
            <div className={styles.legendItem}>
              <span className={styles.legendDot} style={{ background: 'var(--color-price-down)' }} />
              <span className={styles.legendValue}>
                {stats.down > 0 ? <AnimatedCounter target={stats.down} duration={600} /> : 0}
              </span>
              <span className={styles.legendLabel}>Decliners</span>
            </div>
          </div>
        </div>
        </SpotlightGlareCard>

        {/* Card 2: 24h Trading Volume */}
        <SpotlightGlareCard
          glareOpacity={0.14}
          enableTilt={false}
          className="!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none"
        >
        <div className={styles.statCard} style={{ border: 'none', background: 'transparent' }}>
          <div className={styles.statHeader}>
            <span className={styles.statLabel}>24h Trading Volume</span>
            <StatusIndicator
              status="online"
              label={`${stats.totalPairs} venues`}
              className="!py-0.5 !px-2 !text-[10px]"
            />
          </div>
          <span className={styles.statValue}>${formatVolume(stats.totalVol)}</span>
          <div className={styles.volumeSubtext}>
            <span>Aggregate USD Volume</span>
          </div>
        </div>
        </SpotlightGlareCard>

        {/* Card 3: Top Performer */}
        <SpotlightGlareCard
          glareOpacity={0.16}
          enableTilt={false}
          onClick={() => stats.topGainer && handleSelect(stats.topGainer.symbol)}
          className={`!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none ${styles.clickableCard}`}
        >
        <div className={styles.statCard} style={{ border: 'none', background: 'transparent' }}>
          <div className={styles.statHeader}>
            <span className={styles.statLabel}>Top Performer</span>
            <span className={styles.timeframe}>24H</span>
          </div>
          {stats.topGainer?.ticker ? (
            <div className={styles.assetHighlight}>
              <div className={styles.assetMain}>
                <span className={styles.assetSymbol}>{parseSymbol(stats.topGainer.symbol).base}</span>
                <span className={styles.assetQuote}>/ {stats.topGainer.ticker.currency ?? parseSymbol(stats.topGainer.symbol).quote}</span>
              </div>
              <div className={styles.assetMetrics}>
                <span className={`${styles.changeValue} price-up`}>
                  +{stats.topGainer.ticker.priceChangePercent.toFixed(2)}%
                </span>
                <span className={styles.priceValue}>
                  {formatMoney(stats.topGainer.ticker.price, stats.topGainer.ticker.currency, {
                    decimals: priceDecimalsFor(
                      stats.topGainer.ticker.price,
                      stats.topGainer.ticker.currency,
                      stats.topGainer.ticker.market === 'CRYPTO',
                    ),
                  })}
                </span>
              </div>
            </div>
          ) : (
            <div className={styles.skeletonLarge} />
          )}
        </div>
        </SpotlightGlareCard>

        {/* Card 4: Volume Leader */}
        <SpotlightGlareCard
          glareOpacity={0.16}
          enableTilt={false}
          onClick={() => stats.volumeLeader && handleSelect(stats.volumeLeader.symbol)}
          className={`!rounded-xl !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none ${styles.clickableCard}`}
        >
        <div className={styles.statCard} style={{ border: 'none', background: 'transparent' }}>
          <div className={styles.statHeader}>
            <span className={styles.statLabel}>Volume Leader</span>
            <span className={styles.timeframe}>24H</span>
          </div>
          {stats.volumeLeader?.ticker ? (
            <div className={styles.assetHighlight}>
              <div className={styles.assetMain}>
                <span className={styles.assetSymbol}>{parseSymbol(stats.volumeLeader.symbol).base}</span>
                <span className={styles.assetQuote}>/ {stats.volumeLeader.ticker.currency ?? parseSymbol(stats.volumeLeader.symbol).quote}</span>
              </div>
              <div className={styles.assetMetrics}>
                <span className={styles.volumeValue}>
                  {currencySymbol(stats.volumeLeader.ticker.currency)}{formatVolume(stats.volumeLeader.ticker.quoteVolume24h)}
                </span>
                <span className={`${styles.priceValue} ${(stats.volumeLeader.ticker.priceChangePercent ?? 0) >= 0 ? 'price-up' : 'price-down'}`}>
                  {stats.volumeLeader.ticker.priceChangePercent > 0 ? '+' : ''}{stats.volumeLeader.ticker.priceChangePercent.toFixed(2)}%
                </span>
              </div>
            </div>
          ) : (
            <div className={styles.skeletonLarge} />
          )}
        </div>
        </SpotlightGlareCard>
      </div>

      <div className={`card ${styles.mainCard}`}>
        <div className={styles.toolbar}>
          <div className={styles.tabs}>
            {[
              { id: 'ALL', label: 'All Markets' },
              { id: 'US', label: 'US' },
              { id: 'HK', label: 'HK' },
              { id: 'JP', label: 'JP' },
              { id: 'CN', label: 'A-share' },
              { id: 'CRYPTO', label: 'Crypto' },
            ].map(tab => (
              <button
                key={tab.id}
                className={`${styles.tab} ${marketScope === tab.id ? styles.activeTab : ''}`}
                onClick={() => setMarketScope(tab.id)}
              >
                <span>{tab.label}</span>
                <span className={styles.tabCount}>
                  {tab.id === 'ALL' ? markets.length : markets.filter(m => m.ticker?.market === tab.id).length}
                </span>
              </button>
            ))}
          </div>
          <div className={styles.tabs}>
            {[
              { id: 'All', label: 'All', icon: null, count: stats.totalPairs },
              { id: 'Favorites', label: 'Favorites', icon: 'star', count: favorites.length },
              { id: 'Gainers', label: 'Gainers', icon: 'trending-up', count: stats.up },
              { id: 'Losers', label: 'Losers', icon: 'trending-down', count: stats.down },
              { id: 'High Volume', label: 'Top Volume', icon: 'bar-chart-3', count: stats.highVolCount },
              { id: 'Volatile', label: 'Volatile', icon: 'activity' as IconName, count: stats.volatileCount },
            ].map(tab => (
              <button 
                key={tab.id}
                className={`${styles.tab} ${category === tab.id ? styles.activeTab : ''} ${
                  tab.id === 'Gainers' ? styles.tabGainer : 
                  tab.id === 'Losers' ? styles.tabLoser : ''
                }`}
                onClick={() => setCategory(tab.id)}
              >
                {tab.icon && <Icon name={tab.icon as IconName} size="xs" />}
                <span>{tab.label}</span>
                <span className={styles.tabCount}>{tab.count}</span>
              </button>
            ))}
          </div>
          <div className={styles.searchWrapper}>
            <Icon name="search" size="sm" className={styles.searchIcon} />
            <input 
              className={styles.search}
              placeholder="Filter assets..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
            />
          </div>
          <div className={styles.viewToggle}>
            <button 
              className={`${styles.toggleBtn} ${viewMode === 'table' ? styles.activeMode : ''}`} 
              onClick={() => setViewMode('table')}
              title="Table View"
            >
              <Icon name="layout-list" size="sm" />
            </button>
            <button 
              className={`${styles.toggleBtn} ${viewMode === 'grid' ? styles.activeMode : ''}`} 
              onClick={() => setViewMode('grid')}
              title="Grid View"
            >
              <Icon name="layout-grid" size="sm" />
            </button>
          </div>
        </div>

        <div className={styles.tableArea}>
          {filteredMarkets.length === 0 ? (
            <EmptyState
              icon="search"
              title="No matching instruments"
              description="Try clearing the search filter or switching market scope."
              actionLabel={searchTerm ? 'Clear filter' : undefined}
              onAction={searchTerm ? () => { setSearchTerm(''); setCategory('All'); } : undefined}
            />
          ) : viewMode === 'table' ? (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th style={{ width: '40px' }}></th>
                  <th onClick={() => handleSort('symbol')} className={styles.sortable}>Asset</th>
                  <th onClick={() => handleSort('price')} className={styles.sortable}>Last Price</th>
                  <th onClick={() => handleSort('priceChangePercent')} className={styles.sortable}>24h Change</th>
                  <th onClick={() => handleSort('quoteVolume24h')} className={styles.sortable}>24h Volume</th>
                  <th>Indicators</th>
                  <th style={{ width: '120px' }}>Last 24h</th>
                  <th style={{ width: '100px' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredMarkets.map(m => (
                  <tr key={m.symbol} onClick={() => handleSelect(m.symbol)}>
                    <td>
                      <button 
                        className={`${styles.favBtn} ${favorites.includes(m.symbol) ? styles.isFav : ''}`}
                        onClick={e => { e.stopPropagation(); toggleFavorite(m.symbol); }}
                      >
                        <Icon name="star" size="sm" />
                      </button>
                    </td>
                    <td>
                      <div className={styles.assetCell}>
                        <span className={styles.base}>{parseSymbol(m.symbol).base}</span>
                        <span className={styles.quote}>/{m.ticker?.currency ?? parseSymbol(m.symbol).quote}</span>
                      </div>
                    </td>
                    <td className="tabular-nums font-medium">
                      {m.ticker
                        ? formatMoney(m.ticker.price, m.ticker.currency, {
                            decimals: priceDecimalsFor(
                              m.ticker.price,
                              m.ticker.currency,
                              m.ticker.market === 'CRYPTO',
                            ),
                          })
                        : '---'}
                    </td>
                    <td className={`tabular-nums ${(m.ticker?.priceChangePercent ?? 0) >= 0 ? 'price-up' : 'price-down'}`}>
                      {m.ticker ? `${m.ticker.priceChangePercent > 0 ? '+' : ''}${m.ticker.priceChangePercent.toFixed(2)}%` : '---'}
                    </td>
                    <td className="tabular-nums text-secondary">
                      {m.ticker ? formatMoney(m.ticker.quoteVolume24h, m.ticker.currency, { decimals: 0 }) : '---'}
                    </td>
                    <td>
                      <div className={styles.indicatorCell}>
                        {m.indicators ? (
                          <>
                            <span className={`${styles.badge} ${m.indicators.rsi14 && m.indicators.rsi14 > 70 ? styles.warn : ''}`}>
                              RSI: {m.indicators.rsi14?.toFixed(0)}
                            </span>
                            <Icon 
                              name={m.indicators.momentum === 'bullish' ? 'trending-up' : 'trending-down'} 
                              size="xs" 
                              className={m.indicators.momentum === 'bullish' ? 'price-up' : 'price-down'}
                            />
                          </>
                        ) : <div className={styles.skeletonSmall} />}
                      </div>
                    </td>
                    <td>
                      <LazySparkline
                        symbol={m.symbol}
                        loaded={m.sparkline}
                        onEnrich={enrichRow}
                        height={24}
                        width={100}
                        color={(m.ticker?.priceChangePercent ?? 0) >= 0 ? 'var(--color-positive)' : 'var(--color-negative)'}
                        placeholderClass={styles.skeletonWide}
                      />
                    </td>
                    <td>
                      <button className={styles.tradeBtn}>Execute</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className={styles.grid}>
              {filteredMarkets.map(m => (
                <SpotlightGlareCard
                  key={m.symbol}
                  glareOpacity={0.14}
                  enableTilt={false}
                  className={`${styles.card} !bg-[var(--bg-secondary)] !border-[var(--border-subtle)] !text-[var(--text-primary)] !shadow-none`}
                  onClick={() => handleSelect(m.symbol)}
                >
                  <div className={styles.cardTop}>
                    <span className={styles.cardSymbol}>{parseSymbol(m.symbol).base}</span>
                    <span className={`${styles.cardChange} ${(m.ticker?.priceChangePercent ?? 0) >= 0 ? 'price-up' : 'price-down'}`}>
                      {m.ticker ? `${m.ticker.priceChangePercent > 0 ? '+' : ''}${m.ticker.priceChangePercent.toFixed(2)}%` : '---'}
                    </span>
                  </div>
                  <div className={styles.cardPrice}>
                    {m.ticker
                      ? formatMoney(m.ticker.price, m.ticker.currency, {
                          decimals: priceDecimalsFor(
                            m.ticker.price,
                            m.ticker.currency,
                            m.ticker.market === 'CRYPTO',
                          ),
                        })
                      : '---'}
                  </div>
                  <div className={styles.cardChart}>
                    <LazySparkline
                      symbol={m.symbol}
                      loaded={m.sparkline}
                      onEnrich={enrichRow}
                      height={60}
                      width={180}
                      color={(m.ticker?.priceChangePercent ?? 0) >= 0 ? 'var(--color-positive)' : 'var(--color-negative)'}
                      placeholderClass=""
                    />
                  </div>
                  <div className={styles.cardFooter}>
                    <span className="text-secondary">
                      Vol: {m.ticker ? `${currencySymbol(m.ticker.currency)}${formatVolume(m.ticker.quoteVolume24h)}` : '---'}
                    </span>
                    <button className={styles.miniTradeBtn}>Trade</button>
                  </div>
                </SpotlightGlareCard>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
