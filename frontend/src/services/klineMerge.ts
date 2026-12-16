/**
 * K-line series merging for the chart's "load older" paging.
 *
 * The contract, pinned by tests: prepend an immutable historical segment
 * without duplicating candles, and never let a fresh-window refetch (the 60s
 * poller) discard history the user has already paged through. Both rules
 * exist because the chart's `setData` receives whatever this module returns.
 */
import type { KlineData } from '../components/Chart/PriceChart';

/**
 * Prepend strictly-older bars to a series, dropping duplicates by time.
 * Assumes both inputs are ascending; returns a new array, inputs untouched.
 * Returns the original reference when nothing new is added, so the chart
 * effect can skip a redundant setData.
 */
export function prependOlderSegment(series: KlineData[], older: KlineData[]): KlineData[] {
  if (!older.length) return series;
  if (!series.length) return older.slice();
  const cutoff = series[0].time;
  const fresh = older.filter(k => k.time < cutoff);
  if (!fresh.length) return series;
  return [...fresh, ...series];
}

/**
 * Merge a fresh full-window response with a series that may carry paged
 * history: keep every existing bar older than the window's first bar.
 * (A full-window fetch cannot contain those bars — its upstream range starts
 * later — so "keep" here is exact, not best-effort.)
 */
export function keepHistoryAheadOfWindow(series: KlineData[], window: KlineData[]): KlineData[] {
  // 空窗（上游瞬时故障返回空体）也绝不清掉已翻看的历史——"轮询只增不减"
  // 的另一半契约；series 为空时保持返回空窗不变。
  if (!window.length) return series.length ? series : window;
  if (!series.length || series[0].time >= window[0].time) {
    // No paged history ahead: the result is the window itself. When the 60s
    // poller came back with content identical to what the chart already
    // holds, return the PREVIOUS reference instead of the freshly-parsed
    // array — the chart's [klines] effects (main + volume + indicators) all
    // key on this reference, and a new-but-equal array re-ran a full
    // setData + O(n×period) indicator recompute every poll
    // (2026-11-23 review P2). Full OHLCV compare: a same-length array with
    // a revised middle bar must still be caught.
    const identical =
      series.length === window.length &&
      series.every((k, i) => {
        const w = window[i];
        return (
          k.time === w.time &&
          k.open === w.open &&
          k.high === w.high &&
          k.low === w.low &&
          k.close === w.close &&
          k.volume === w.volume
        );
      });
    if (identical) return series;
    return window;
  }
  const cutoff = window[0].time;
  const older = series.filter(k => k.time < cutoff);
  if (!older.length) return window;
  // With paged history ahead, the old [...older, ...window] always allocated
  // a fresh array — even for an identical poll — re-triggering the chart's
  // setData + indicator recompute every 60s (2026-11-23 second review P2-D).
  // older is a prefix of series by construction (filter < cutoff), so only
  // the window suffix needs the full OHLCV check.
  const offset = older.length;
  const identical =
    series.length === offset + window.length &&
    window.every((w, i) => {
      const k = series[offset + i];
      return (
        k.time === w.time &&
        k.open === w.open &&
        k.high === w.high &&
        k.low === w.low &&
        k.close === w.close &&
        k.volume === w.volume
      );
    });
  if (identical) return series;
  return [...older, ...window];
}

/**
 * Compute a safe `minBarSpacing` floor for lightweight-charts `fitContent()`
 * so multi-decade daily histories (~6,000+ bars) fit cleanly inside a single
 * viewport instead of being clipped to ~1,800 bars by the 0.5px default.
 */
export function computeFitMinBarSpacing(
  containerWidth: number,
  barCount: number,
  rightOffset: number = 12,
): number {
  const width = containerWidth > 0 ? containerWidth : 800;
  const count = barCount > 0 ? barCount : 1;
  return Math.max(0.05, Math.min(0.5, (width * 0.9) / (count + rightOffset)));
}

/**
 * Whether a live tick (`tickSec`) belongs to the active monthly candle (`barSec`)
 * in the symbol's market timezone, handling 28/29/30/31-day calendar months.
 */
export function isSameMonthlyCandle(
  barSec: number,
  tickSec: number,
  timeZone: string = 'UTC',
): boolean {
  if (tickSec < barSec) return false;
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
    });
    return fmt.format(new Date(tickSec * 1000)) === fmt.format(new Date(barSec * 1000));
  } catch {
    const a = new Date(barSec * 1000);
    const b = new Date(tickSec * 1000);
    return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth();
  }
}
