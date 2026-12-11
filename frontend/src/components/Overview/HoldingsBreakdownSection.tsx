import type { CSSProperties } from 'react';
import { Icon, type IconName } from '../Icon';
import { SpotlightGlareCard } from '../awesome-ui/SpotlightGlareCard';
import { EmptyState } from '../awesome-ui/EmptyState';
import { AnimatedCounter } from '../awesome-ui/AnimatedCounter';
import { useI18n } from '../../i18n';
import { formatMoney, priceDecimalsFor } from '../../utils/money';
import {
  formatCompactUsd,
  formatPercent,
  formatQtyClean,
  usd,
  usdSigned,
  type MarketExposureItem,
  type OverviewActivityEntry,
  type OverviewAssetRow,
  type OverviewTotals,
  type OverviewTradingStats,
  type SortField,
  type SortOrder,
} from './overviewFormatters';
import styles from '../../pages/AssetDetailPage.module.css';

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
      style={{ '--stat-color': colorMap[color] } as CSSProperties}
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

export interface HoldingsBreakdownSectionProps {
  totals: OverviewTotals;
  tradingStats: OverviewTradingStats;
  assetList: OverviewAssetRow[];
  filteredAssets: OverviewAssetRow[];
  marketExposure: MarketExposureItem[];
  recentActivity: OverviewActivityEntry[];
  searchQuery: string;
  onSearchChange: (q: string) => void;
  sortField: SortField;
  sortOrder: SortOrder;
  onSort: (field: SortField) => void;
  formatTimeAgo: (timestamp: number) => string;
  onTrade: (symbol: string) => void;
  onNavigate: (path: string) => void;
}

export function HoldingsBreakdownSection({
  totals,
  tradingStats,
  assetList,
  filteredAssets,
  marketExposure,
  recentActivity,
  searchQuery,
  onSearchChange,
  sortField,
  sortOrder,
  onSort,
  formatTimeAgo,
  onTrade,
  onNavigate,
}: HoldingsBreakdownSectionProps) {
  const { t } = useI18n();

  return (
    <>
      {/* Quick Stats */}
      <section className={styles.statsSection}>
        <div className={styles.statsGrid}>
          <StatCard
            label={t.assets.openPositions}
            value={tradingStats.positionCount}
            icon="briefcase"
            color="blue"
            onClick={() => onNavigate('/trade')}
          />
          <StatCard
            label={t.assets.openOrders}
            value={tradingStats.openOrderCount}
            icon="list"
            color="orange"
            onClick={() => onNavigate('/orders')}
          />
          <StatCard
            label={t.assets.activeTriggers}
            value={tradingStats.activeTriggerCount}
            icon="zap"
            color="purple"
            onClick={() => onNavigate('/orders')}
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
                  onChange={(e) => onSearchChange(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className={styles.tableWrapper}>
            <table className={styles.assetTable}>
              <thead>
                <tr>
                  <th>{t.assets.colAsset}</th>
                  <th className={styles.sortable} onClick={() => onSort('balance')}>
                    {t.assets.colBalance}
                    {sortField === 'balance' && (
                      <Icon name={sortOrder === 'desc' ? 'chevron-down' : 'chevron-up'} size="xs" />
                    )}
                  </th>
                  <th className={styles.sortable} onClick={() => onSort('value')}>
                    {t.assets.colValueUsd}
                    {sortField === 'value' && (
                      <Icon name={sortOrder === 'desc' ? 'chevron-down' : 'chevron-up'} size="xs" />
                    )}
                  </th>
                  <th>{t.assets.colPrice}</th>
                  <th className={styles.sortable} onClick={() => onSort('pnl')}>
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
                        onAction={() => onNavigate('/trade')}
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
                            onClick={() => onTrade(asset.symbol)}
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
              <button className={styles.viewAllBtn} onClick={() => onNavigate('/orders')}>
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
                  onAction={() => onNavigate('/trade')}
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
                  onClick={() => onTrade(tradingStats.bestAsset!.asset)}
                >
                  {t.assets.btnTrade}
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}
