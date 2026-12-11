import { formatMoney } from '../../utils/money';
import type { MarketCode } from '../../types/markets';
import type { MarketTicker } from '../../services/marketDataService';

export type TimeRange = '1D' | '7D' | '30D' | 'ALL';
export type SortField = 'value' | 'balance' | 'pnl' | 'pnlPercent';
export type SortOrder = 'asc' | 'desc';

export interface OverviewAssetRow {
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
}

export interface OverviewTotals {
  totalValue: number;
  totalUnrealizedPnl: number;
  totalRealizedPnl: number;
  totalPnl: number;
  pnlPercent: number;
  availableBalance: number;
  buyingPower: number;
  positionValue: number;
  roi: number;
}

export interface OverviewTradingStats {
  positionCount: number;
  openOrderCount: number;
  activeTriggerCount: number;
  totalTrades: number;
  volume24h: number;
  winRate: number | null;
  bestAsset: OverviewAssetRow | undefined;
}

export interface MarketExposureItem {
  key: string;
  label: string;
  value: number;
  color: string;
}

export interface OverviewActivityEntry {
  type: 'trade' | 'order' | 'trigger';
  title: string;
  description: string;
  time: number;
  value?: string;
  isPositive?: boolean;
}

export interface BreadthStats {
  advancers: number;
  decliners: number;
  flat: number;
  total: number;
  gainers: MarketTicker[];
  losers: MarketTicker[];
}

export function formatCompactUsd(value: number, decimals = 2): string {
  if (Math.abs(value) >= 1_000_000_000_000) return `$${(value / 1_000_000_000_000).toFixed(2)}T`;
  if (Math.abs(value) >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 1_000) return `$${(value / 1_000).toFixed(2)}K`;
  return `$${value.toFixed(decimals)}`;
}

export function formatQtyClean(raw: string | number, decimals = 2): string {
  const num = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!Number.isFinite(num)) return '0';
  if (Math.abs(num % 1) < 1e-8) return num.toFixed(decimals === 0 ? 0 : 0);
  return Number(num.toFixed(6)).toString();
}

export function formatPercent(value: number): string {
  const prefix = value >= 0 ? '+' : '';
  return `${prefix}${value.toFixed(2)}%`;
}

export function usd(value: number): string {
  return formatMoney(value, 'USD');
}

export function usdSigned(value: number): string {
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

export function formatHoverTimestamp(times: number[] | undefined, idx: number): string {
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
