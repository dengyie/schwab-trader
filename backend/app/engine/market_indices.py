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

import httpx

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


# Curated major benchmarks across all supported markets (US / HK / JP / CN / CRYPTO).
# ``proxy_symbol`` is a liquid tradable instrument in the terminal so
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
    IndexDef("BTC-USD", "CRYPTO", "USD", "Bitcoin", "比特币", "BTC-USD"),
    IndexDef("ETH-USD", "CRYPTO", "USD", "Ethereum", "以太坊", "ETH-USD"),
    IndexDef("SOL-USD", "CRYPTO", "USD", "Solana", "Solana", "SOL-USD"),
    IndexDef("BNB-USD", "CRYPTO", "USD", "BNB", "币安币", "BNB-USD"),
)

_QUOTE_TTL_OPEN = 60.0
_QUOTE_TTL_CLOSED = 300.0
_SPARKLINE_TTL = 600.0
_CRYPTO_MACRO_TTL = 300.0
_SPARKLINE_POINTS = 24
_FETCH_WORKERS = 6

_COINGECKO_GLOBAL_URL = "https://api.coingecko.com/api/v3/global"
_COINGECKO_MARKETS_URL = "https://api.coingecko.com/api/v3/coins/markets"
_FEAR_GREED_URL = "https://api.alternative.me/fng/?limit=1"
_CRYPTO_LEADERS_TTL = 180.0
_STABLECOIN_SYMBOLS = frozenset({"USDT", "USDC", "DAI", "FDUSD", "TUSD", "USDE", "BUSD", "PYUSD", "USDD"})

_cache_lock = threading.Lock()
_quote_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_sparkline_cache: Dict[str, Tuple[float, List[float]]] = {}
_crypto_macro_cache: Optional[Tuple[float, Dict[str, Any]]] = None
_crypto_leaders_cache: Optional[Tuple[float, List[Dict[str, Any]]]] = None
_macro_failed_at: float = 0.0
_leaders_failed_at: float = 0.0
_FAILURE_COOLDOWN = 60.0
_refresh_lock = threading.Lock()
_macro_refresh_lock = threading.Lock()
_leaders_refresh_lock = threading.Lock()
_FETCH_POOL: Optional[ThreadPoolExecutor] = None
_POOL_LOCK = threading.Lock()


def _get_fetch_pool() -> ThreadPoolExecutor:
    global _FETCH_POOL
    with _POOL_LOCK:
        if _FETCH_POOL is None:
            _FETCH_POOL = ThreadPoolExecutor(max_workers=_FETCH_WORKERS, thread_name_prefix="idx-fetch")
        return _FETCH_POOL


def _ttl_for(market_code: str) -> float:
    m = MARKETS.get(market_code)
    if m is not None and is_market_open(m):
        return _QUOTE_TTL_OPEN
    return _QUOTE_TTL_CLOSED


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


def _fetch_crypto_macro_raw() -> Optional[Dict[str, Any]]:
    """Fetch total crypto market cap, BTC/ETH dominance, 24h volume & Fear/Greed."""
    out: Dict[str, Any] = {}
    headers = {"User-Agent": "Mozilla/5.0"}
    try:
        with httpx.Client(headers=headers, timeout=4.0) as client:
            try:
                cg = client.get(_COINGECKO_GLOBAL_URL)
                if cg.status_code == 200:
                    data = (cg.json() or {}).get("data") or {}
                    mcap_usd = (data.get("total_market_cap") or {}).get("usd")
                    vol_usd = (data.get("total_volume") or {}).get("usd")
                    dom = data.get("market_cap_percentage") or {}
                    chg_pct = data.get("market_cap_change_percentage_24h_usd")
                    if isinstance(mcap_usd, (int, float)) and mcap_usd > 0:
                        out["total_market_cap_usd"] = round(float(mcap_usd), 2)
                    if isinstance(vol_usd, (int, float)) and vol_usd >= 0:
                        out["total_volume_24h_usd"] = round(float(vol_usd), 2)
                    if isinstance(dom.get("btc"), (int, float)):
                        out["btc_dominance"] = round(float(dom["btc"]), 2)
                    if isinstance(dom.get("eth"), (int, float)):
                        out["eth_dominance"] = round(float(dom["eth"]), 2)
                    if isinstance(chg_pct, (int, float)):
                        out["market_cap_change_24h_pct"] = round(float(chg_pct), 2)
                    if isinstance(data.get("active_cryptocurrencies"), int):
                        out["active_cryptocurrencies"] = data["active_cryptocurrencies"]
            except Exception as exc:
                logger.debug("CoinGecko global macro fetch skipped: %s", exc)

            try:
                fg = client.get(_FEAR_GREED_URL)
                if fg.status_code == 200:
                    rows = (fg.json() or {}).get("data") or []
                    if rows and isinstance(rows[0], dict):
                        val_raw = rows[0].get("value")
                        cls_raw = rows[0].get("value_classification")
                        if val_raw is not None:
                            out["fear_greed_value"] = int(val_raw)
                        if cls_raw:
                            out["fear_greed_label"] = str(cls_raw)
            except Exception as exc:
                logger.debug("Fear & Greed fetch skipped: %s", exc)
    except Exception as exc:
        logger.debug("Crypto macro client failed: %s", exc)
    return out or None


def _get_crypto_macro(now: float) -> Optional[Dict[str, Any]]:
    global _crypto_macro_cache, _macro_failed_at
    with _cache_lock:
        hit = _crypto_macro_cache
        failed_at = _macro_failed_at
    if hit is not None and (now - hit[0] < _CRYPTO_MACRO_TTL):
        return dict(hit[1])
    if not settings.intl_market_data_enabled:
        return dict(hit[1]) if hit is not None else None
    if failed_at and (now - failed_at < _FAILURE_COOLDOWN):
        return dict(hit[1]) if hit is not None else None

    with _macro_refresh_lock:
        with _cache_lock:
            hit = _crypto_macro_cache
            failed_at = _macro_failed_at
        now_inner = time.time()
        if hit is not None and (now_inner - hit[0] < _CRYPTO_MACRO_TTL):
            return dict(hit[1])
        if failed_at and (now_inner - failed_at < _FAILURE_COOLDOWN):
            return dict(hit[1]) if hit is not None else None
        fresh = _fetch_crypto_macro_raw()
        ts = time.time()
        with _cache_lock:
            if fresh:
                _macro_failed_at = 0.0
                # Merge over stale fields if one of the two upstreams failed transiently
                merged = dict(_crypto_macro_cache[1]) if _crypto_macro_cache else {}
                merged.update(fresh)
                _crypto_macro_cache = (ts, merged)
                return dict(merged)
            _macro_failed_at = ts
            return dict(_crypto_macro_cache[1]) if _crypto_macro_cache else None


def _refresh_stale_indices(stale_defs: List[IndexDef], now: float) -> None:
    if not stale_defs:
        return
    with _refresh_lock:
        with _cache_lock:
            still_stale = [
                idx for idx in stale_defs
                if idx.symbol not in _quote_cache or (now - _quote_cache[idx.symbol][0] >= _ttl_for(idx.market))
            ]
        if not still_stale:
            return

        pool = _get_fetch_pool()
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


def get_global_indices(feed: Any = None) -> Dict[str, Any]:
    """Return all curated global indices grouped cleanly with market clocks."""
    now = time.time()

    macro_future = None
    if settings.intl_market_data_enabled:
        # Refresh crypto macro concurrently when stale so cold-start latency doesn't stack.
        with _cache_lock:
            macro_stale = _crypto_macro_cache is None or (now - _crypto_macro_cache[0] >= _CRYPTO_MACRO_TTL)
        if macro_stale:
            macro_future = _get_fetch_pool().submit(_get_crypto_macro, now)

    if settings.intl_market_data_enabled:
        with _cache_lock:
            stale = [
                idx for idx in GLOBAL_INDICES
                if idx.symbol not in _quote_cache or (now - _quote_cache[idx.symbol][0] >= _ttl_for(idx.market))
            ]
        if stale:
            _refresh_stale_indices(stale, now)

    if macro_future is not None:
        try:
            crypto_macro = macro_future.result(timeout=4.5)
        except Exception:
            with _cache_lock:
                crypto_macro = dict(_crypto_macro_cache[1]) if _crypto_macro_cache else None
    else:
        crypto_macro = _get_crypto_macro(now)

    indices_out: List[Dict[str, Any]] = []
    with _cache_lock:
        for idx in GLOBAL_INDICES:
            q_hit = _quote_cache.get(idx.symbol)
            sp_hit = _sparkline_cache.get(idx.symbol)
            q_data = dict(q_hit[1]) if q_hit else None
            sparkline = list(sp_hit[1]) if sp_hit else []

            # In offline simulation mode (no Yahoo access), derive benchmark
            # readings from the active simulation feed's proxy instruments when present
            # so local dev remains informative without inventing numbers.
            if q_data is None and not settings.intl_market_data_enabled and feed is not None and idx.market in ("US", "CRYPTO"):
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
        "crypto_macro": crypto_macro,
    }


def _fetch_crypto_leaders_raw() -> Optional[List[Dict[str, Any]]]:
    """Fetch top tradable crypto assets by market cap (excluding pegged stablecoins)."""
    try:
        with httpx.Client(headers={"User-Agent": "Mozilla/5.0"}, timeout=5.0) as client:
            resp = client.get(
                _COINGECKO_MARKETS_URL,
                params={
                    "vs_currency": "usd",
                    "order": "market_cap_desc",
                    "per_page": "18",
                    "page": "1",
                    "sparkline": "true",
                    "price_change_percentage": "24h,7d",
                },
            )
            if resp.status_code != 200:
                return None
            rows = resp.json() or []
            out: List[Dict[str, Any]] = []
            for row in rows:
                sym = str(row.get("symbol") or "").upper()
                if not sym or sym in _STABLECOIN_SYMBOLS or not sym.isalnum() or len(sym) > 10:
                    continue
                price = row.get("current_price")
                if not isinstance(price, (int, float)) or price <= 0:
                    continue
                sp = ((row.get("sparkline_in_7d") or {}).get("price")) or []
                # Downsample 168 hourly points to 28 evenly spaced points for crisp mini-charts.
                if len(sp) > 28:
                    step = max(1, len(sp) // 28)
                    sp = [round(float(p), 6) for p in sp[::step]][-28:]
                else:
                    sp = [round(float(p), 6) for p in sp]
                out.append({
                    "id": str(row.get("id") or sym.lower()),
                    "symbol": sym,
                    "pair": f"{sym}-USD",
                    "name": str(row.get("name") or sym),
                    "rank": int(row.get("market_cap_rank") or (len(out) + 1)),
                    "price": round(float(price), 6),
                    "market_cap": float(row.get("market_cap") or 0),
                    "volume_24h": float(row.get("total_volume") or 0),
                    "high_24h": float(row.get("high_24h") or price),
                    "low_24h": float(row.get("low_24h") or price),
                    "change_24h_pct": round(float(row.get("price_change_percentage_24h") or 0), 2),
                    "change_7d_pct": round(float(row.get("price_change_percentage_7d_in_currency") or 0), 2),
                    "sparkline_7d": sp,
                })
                if len(out) >= 12:
                    break
            return out or None
    except Exception as exc:
        logger.debug("Crypto leaders fetch skipped: %s", exc)
        return None


def get_crypto_leaders() -> Dict[str, Any]:
    """Return cached top tradable crypto assets by market cap + macro snapshot."""
    global _crypto_leaders_cache, _leaders_failed_at
    now = time.time()
    with _cache_lock:
        hit = _crypto_leaders_cache
        failed_at = _leaders_failed_at
    if hit is not None and (now - hit[0] < _CRYPTO_LEADERS_TTL):
        return {
            "updated_at": int(hit[0] * 1000),
            "leaders": [dict(r) for r in hit[1]],
            "macro": _get_crypto_macro(now),
        }
    if not settings.intl_market_data_enabled:
        return {
            "updated_at": int((hit[0] if hit else now) * 1000),
            "leaders": [dict(r) for r in hit[1]] if hit else [],
            "macro": _get_crypto_macro(now),
        }
    if failed_at and (now - failed_at < _FAILURE_COOLDOWN):
        return {
            "updated_at": int((hit[0] if hit else now) * 1000),
            "leaders": [dict(r) for r in hit[1]] if hit else [],
            "macro": _get_crypto_macro(now),
        }

    with _leaders_refresh_lock:
        with _cache_lock:
            hit = _crypto_leaders_cache
            failed_at = _leaders_failed_at
        now_inner = time.time()
        if hit is not None and (now_inner - hit[0] < _CRYPTO_LEADERS_TTL):
            return {
                "updated_at": int(hit[0] * 1000),
                "leaders": [dict(r) for r in hit[1]],
                "macro": _get_crypto_macro(now_inner),
            }
        if failed_at and (now_inner - failed_at < _FAILURE_COOLDOWN):
            return {
                "updated_at": int((hit[0] if hit else now_inner) * 1000),
                "leaders": [dict(r) for r in hit[1]] if hit else [],
                "macro": _get_crypto_macro(now_inner),
            }
        fresh = _fetch_crypto_leaders_raw()
        ts = time.time()
        with _cache_lock:
            if fresh:
                _leaders_failed_at = 0.0
                _crypto_leaders_cache = (ts, fresh)
                leaders = [dict(r) for r in fresh]
                stamp = ts
            elif _crypto_leaders_cache is not None:
                _leaders_failed_at = ts
                leaders = [dict(r) for r in _crypto_leaders_cache[1]]
                stamp = _crypto_leaders_cache[0]
            else:
                _leaders_failed_at = ts
                leaders = []
                stamp = ts
    return {
        "updated_at": int(stamp * 1000),
        "leaders": leaders,
        "macro": _get_crypto_macro(stamp),
    }


def clear_indices_cache() -> None:
    """Reset in-memory index caches (used by tests)."""
    global _crypto_macro_cache, _crypto_leaders_cache, _macro_failed_at, _leaders_failed_at
    with _cache_lock:
        _quote_cache.clear()
        _sparkline_cache.clear()
        _crypto_macro_cache = None
        _crypto_leaders_cache = None
        _macro_failed_at = 0.0
        _leaders_failed_at = 0.0
