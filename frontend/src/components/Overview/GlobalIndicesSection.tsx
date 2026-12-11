import { Icon } from '../Icon';
import { Sparkline } from '../Chart/Sparkline';
import { SpotlightGlareCard } from '../awesome-ui/SpotlightGlareCard';
import { AnimatedCounter } from '../awesome-ui/AnimatedCounter';
import { useI18n } from '../../i18n';
import { MARKET_CODES } from '../../store/marketsStore';
import { formatMoney, formatPriceByDecimals, priceDecimalsFor } from '../../utils/money';
import type {
  CryptoLeadersResponse,
  GlobalIndicesResponse,
  MarketIndexQuote,
  MarketTicker,
} from '../../services/marketDataService';
import type { MarketClockInfo, MarketDef, SessionState } from '../../types/markets';
import { formatCompactUsd, formatPercent, type BreadthStats } from './overviewFormatters';
import styles from '../../pages/AssetDetailPage.module.css';

function sessionDotClass(session?: SessionState): string {
  if (session === 'open') return styles.sessionDotOpen;
  if (session === 'break') return styles.sessionDotBreak;
  if (session === 'pre') return styles.sessionDotPre;
  return '';
}

export interface GlobalIndicesSectionProps {
  markets: MarketDef[];
  clockOf: (code: string) => MarketClockInfo | undefined;
  sessionLabel: (clk?: MarketClockInfo) => string;
  fxRates: Record<string, number>;
  indicesByMarket: Record<string, MarketIndexQuote[]>;
  indicesResp: GlobalIndicesResponse | null;
  cryptoLeaders: CryptoLeadersResponse | null;
  allTickers: MarketTicker[];
  refreshingMarkets: boolean;
  breadthStats: BreadthStats;
  onTrade: (symbol: string) => void;
  onViewAllMarkets: () => void;
}

export function GlobalIndicesSection({
  markets,
  clockOf,
  sessionLabel,
  fxRates,
  indicesByMarket,
  indicesResp,
  cryptoLeaders,
  allTickers,
  refreshingMarkets,
  breadthStats,
  onTrade,
  onViewAllMarkets,
}: GlobalIndicesSectionProps) {
  const { t, locale } = useI18n();

  return (
    <section className={styles.marketSection}>
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle}>
          <Icon name="globe" size="sm" />
          {t.assets.globalMarketsPulse}
        </h2>
        <button className={styles.viewAllBtn} onClick={onViewAllMarkets}>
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
                          onClick={() => onTrade(idx.proxy_symbol)}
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
                onClick={onViewAllMarkets}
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
                        onClick={() => onTrade(coin.pair)}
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
                              onTrade(coin.pair);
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
                    onClick={() => onTrade(tk.symbol)}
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
                    onClick={() => onTrade(tk.symbol)}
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
  );
}
