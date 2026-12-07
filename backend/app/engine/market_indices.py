"""
Curated broad-market index quotes & sparklines across US, HK, JP, and CN.

Provides an at-a-glance global market overview without polluting the tradable
order book or dynamic subscription cap. Uses Yahoo Finance chart metadata +
hourly bars with TTL caching, single-flight refresh locking, and zero network
calls when ``intl_market_data_enabled`` is False in simulation/test mode.
"""
from __future__ import annotations

import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait as wait_futures
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from app.adapters.yahoo_adapter import YahooFinanceAdapter
from app.core.config import settings
from app.core.markets import MARKETS, is_market_open, market_clock

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class IndexDef:
    symbol: str
    market: str
    currency: str
    name_en: str
    name_zh: str
    proxy_symbol: str


# Curated major benchmarks across all four supported markets.
# ``proxy_symbol`` is a liquid tradable ETF/instrument in the terminal so
# clicking an index card can jump directly into /trade.
GLOBAL_INDICES: Tuple[IndexDef, ...] = (
    IndexDef("^GSPC", "US", "USD", "S&P 500", "标普 500", "SPY"),
    IndexDef("^IXIC", "US", "USD", "NASDAQ", "纳斯达克", "QQQ"),
    IndexDef("^DJI", "US", "USD", "Dow Jones", "道琼斯", "DIA"),
    IndexDef("^HSI", "HK", "HKD", "Hang Seng", "恒生指数", "2800.HK"),
    IndexDef("^N225", "JP", "JPY", "Nikkei 225", "日经 225", "1321.T"),
    IndexDef("000001.SS", "CN", "CNY", "SSE Composite", "上证指数", "510300.SS"),
    IndexDef("399001.SZ", "CN", "CNY", "SZSE Component", "深证成指", "159915.SZ"),
    IndexDef("000300.SS", "CN", "CNY", "CSI 300", "沪深 300", "510300.SS"),
)

_QUOTE_TTL_OPEN = 60.0
_QUOTE_TTL_CLOSED = 300.0
_SPARKLINE_TTL = 600.0
_SPARKLINE_POINTS = 24
_FETCH_WORKERS = 4

_cache_lock = threading.Lock()
_quote_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_sparkline_cache: Dict[str, Tuple[float, List[float]]] = {}
_refresh_lock = threading.Lock()


def _any_market_open() -> bool:
    return any(is_market_open(m) for m in MARKETS.all())


def _fetch_one_index(idx: IndexDef, now: float) -> Tuple[Optional[Dict[str, Any]], Optional[List[float]]]:
    """Fetch quote metadata (and sparkline if stale) for one index."""
    meta = YahooFinanceAdapter.fetch_meta(idx.symbol)
    quote_data: Optional[Dict[str, Any]] = None
    if meta:
        price = None
        for key in ("regularMarketPrice", "previousClose", "chartPreviousClose"):
            val = meta.get(key)
            if isinstance(val, (int, float)) and val > 0:
                price = float(val)
                break
        if price is not None:
            prev_raw = meta.get("chartPreviousClose") or meta.get("previousClose")
            prev_close = float(prev_raw) if isinstance(prev_raw, (int, float)) and prev_raw > 0 else price
            change = price - prev_close
            change_pct = (change / prev_close * 100.0) if prev_close > 0 else 0.0
            day_high = meta.get("regularMarketDayHigh")
            day_low = meta.get("regularMarketDayLow")
            quote_data = {
                "price": round(price, 4),
                "prev_close": round(prev_close, 4),
                "change": round(change, 4),
                "change_pct": round(change_pct, 2),
                "day_high": round(float(day_high), 4) if isinstance(day_high, (int, float)) and day_high > 0 else None,
                "day_low": round(float(day_low), 4) if isinstance(day_low, (int, float)) and day_low > 0 else None,
                "market_time": meta.get("regularMarketTime"),
            }

    sparkline: Optional[List[float]] = None
    with _cache_lock:
        sp_hit = _sparkline_cache.get(idx.symbol)
        sp_fresh = sp_hit is not None and (now - sp_hit[0] < _SPARKLINE_TTL)
    if not sp_fresh:
        bars = YahooFinanceAdapter.fetch_bars(idx.symbol, timeframe="1h")
        if bars:
            sparkline = [round(b.close, 4) for b in bars[-_SPARKLINE_POINTS:]]

    return quote_data, sparkline


def _refresh_stale_indices(stale_defs: List[IndexDef], now: float) -> None:
    if not stale_defs:
        return
    with _refresh_lock:
        with _cache_lock:
            ttl = _QUOTE_TTL_OPEN if _any_market_open() else _QUOTE_TTL_CLOSED
            still_stale = [
                idx for idx in stale_defs
                if idx.symbol not in _quote_cache or (now - _quote_cache[idx.symbol][0] >= ttl)
            ]
        if not still_stale:
            return

        pool = ThreadPoolExecutor(max_workers=_FETCH_WORKERS, thread_name_prefix="idx-fetch")
        try:
            futures = {pool.submit(_fetch_one_index, idx, now): idx for idx in still_stale}
            done, not_done = wait_futures(futures.keys(), timeout=10.0)
            for fut in not_done:
                idx = futures[fut]
                logger.warning("Index fetch timed out for %s", idx.symbol)
            for fut in done:
                idx = futures[fut]
                try:
                    q_data, sp = fut.result()
                except Exception as exc:
                    logger.warning("Index fetch failed for %s: %s", idx.symbol, exc)
                    continue
                ts = time.time()
                with _cache_lock:
                    if q_data is not None:
                        _quote_cache[idx.symbol] = (ts, q_data)
                    if sp is not None:
                        _sparkline_cache[idx.symbol] = (ts, sp)
        finally:
            pool.shutdown(wait=False, cancel_futures=True)


def get_global_indices(feed: Any = None) -> Dict[str, Any]:
    """Return all curated global indices grouped cleanly with market clocks."""
    now = time.time()
    ttl = _QUOTE_TTL_OPEN if _any_market_open() else _QUOTE_TTL_CLOSED

    if settings.intl_market_data_enabled:
        with _cache_lock:
            stale = [
                idx for idx in GLOBAL_INDICES
                if idx.symbol not in _quote_cache or (now - _quote_cache[idx.symbol][0] >= ttl)
            ]
        if stale:
            _refresh_stale_indices(stale, now)

    indices_out: List[Dict[str, Any]] = []
    with _cache_lock:
        for idx in GLOBAL_INDICES:
            q_hit = _quote_cache.get(idx.symbol)
            sp_hit = _sparkline_cache.get(idx.symbol)
            q_data = dict(q_hit[1]) if q_hit else None
            sparkline = list(sp_hit[1]) if sp_hit else []

            # In offline simulation mode (no Yahoo access), derive US benchmark
            # readings from the active simulation feed's proxy ETFs when present
            # so local dev remains informative without inventing numbers.
            if q_data is None and not settings.intl_market_data_enabled and feed is not None and idx.market == "US":
                proxy_q = feed.get_latest_quote(idx.proxy_symbol) if hasattr(feed, "get_latest_quote") else None
                if proxy_q and getattr(proxy_q, "last", 0) > 0:
                    prev = float(proxy_q.prev_close or proxy_q.last)
                    chg = float(proxy_q.last) - prev
                    pct = (chg / prev * 100.0) if prev > 0 else 0.0
                    q_data = {
                        "price": round(float(proxy_q.last), 4),
                        "prev_close": round(prev, 4),
                        "change": round(chg, 4),
                        "change_pct": round(pct, 2),
                        "day_high": proxy_q.day_high,
                        "day_low": proxy_q.day_low,
                        "market_time": int(proxy_q.timestamp.timestamp()) if proxy_q.timestamp else None,
                    }

            indices_out.append({
                "symbol": idx.symbol,
                "market": idx.market,
                "currency": idx.currency,
                "name_en": idx.name_en,
                "name_zh": idx.name_zh,
                "proxy_symbol": idx.proxy_symbol,
                "price": q_data["price"] if q_data else None,
                "prev_close": q_data["prev_close"] if q_data else None,
                "change": q_data["change"] if q_data else None,
                "change_pct": q_data["change_pct"] if q_data else None,
                "day_high": q_data["day_high"] if q_data else None,
                "day_low": q_data["day_low"] if q_data else None,
                "sparkline": sparkline,
            })

    clocks = {m.code: market_clock(m) for m in MARKETS.all()}
    return {
        "updated_at": int(now * 1000),
        "clocks": clocks,
        "indices": indices_out,
    }


def clear_indices_cache() -> None:
    """Reset in-memory index caches (used by tests)."""
    with _cache_lock:
        _quote_cache.clear()
        _sparkline_cache.clear()
