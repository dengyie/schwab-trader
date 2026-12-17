"""
Dedicated real-time 24/7 market data feed for CRYPTO pairs.

Uses Coinbase Exchange public endpoints for active L2 order book depth,
tight BBO quotes, 24h range stats, and real-time trade prints, falling back
to Yahoo Finance metadata for exotic pairs not listed on Coinbase. Historical
candles continue using the shared ``BarCache`` + ``YahooFinanceAdapter``
pipeline so all eight chart timeframes and disk persistence stay unified.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Callable, Deque, Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

import httpx

from app.adapters.alpaca_adapter import _parse_alpaca_timestamp
from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
from app.adapters.yahoo_adapter import YahooFinanceAdapter
from app.core.markets import freshness_updates, resolve_symbol
from app.core.timeframes import (
    HIST_PAGE_BARS,
    HIST_PAGE_SPAN_SECONDS,
    HIST_SEGMENT_BARS,
    HIST_SEGMENT_TTL_SECONDS,
    TIMEFRAME_SPAN_DAYS,
    TIMEFRAME_TTLS,
)
from app.engine.bar_cache import BarCache
from app.engine.feed_utils import notify_listeners
from app.models.trading import Bar, OrderSide, Quote, Trade, utc_now

logger = logging.getLogger(__name__)


class CryptoFeedService:
    """24/7 spot crypto feed backed by Coinbase Exchange + Yahoo bar cache."""

    COINBASE_BASE = "https://api.exchange.coinbase.com"
    POLL_SECONDS = 1.5
    IDLE_POLL_SECONDS = 30.0
    POLL_CONCURRENCY = 4
    CACHE_SECONDS = 1.2
    STATS_TTL_SECONDS = 60.0
    UNSUPPORTED_TTL_SECONDS = 600.0
    MAX_BAR_ENTRIES = 160
    BAR_CACHE_SECONDS = 20.0
    ON_DEMAND_TTL = 180.0
    DEPTH_LEVELS = 20
    MAX_RECENT_TRADES = 30
    COINBASE_MAX_CANDLES = 300
    COINBASE_GRANULARITIES: Dict[str, int] = {
        "1m": 60,
        "5m": 300,
        "15m": 900,
        "1h": 3600,
        "4h": 3600,
        "1d": 86400,
    }
    CRYPTO_BAR_CACHE_VERSION = 5
    ARCHIVE_TIMEFRAME = "1d_archive"
    MAX_BFX_WINDOW_CACHE = 48

    def __init__(
        self,
        symbols: Optional[List[str]] = None,
        enabled: bool = True,
        cache_dir: Optional[str] = None,
    ):
        self._catalog = {s.upper() for s in (symbols or [])}
        self._active: Dict[str, float] = {}
        self._on_demand: Dict[str, float] = {}
        self._fetched_at: Dict[str, float] = {}
        self._book_fetched_at: Dict[str, float] = {}
        self._trades_fetched_at: Dict[str, float] = {}
        self._stats_fetched_at: Dict[str, float] = {}
        self._on_demand_polled_at: Dict[str, float] = {}
        self._coinbase_unsupported_at: Dict[str, float] = {}
        self._backoff_until: float = 0.0
        self._lock = threading.RLock()
        self._enabled = enabled
        self._running = False
        self._stopped = False
        self._task: Optional[asyncio.Task] = None

        self.latest_quotes: Dict[str, Quote] = {}
        self.last_trade_prices: Dict[str, float] = {}
        self._daily_stats: Dict[str, Dict[str, float]] = {}
        self._latest_books: Dict[str, Dict[str, Any]] = {}
        self._recent_trades: Dict[str, Deque[Trade]] = {}
        self._seen_trade_ids: Dict[str, Deque[str]] = {}
        self._live_bars: Dict[str, Bar] = {}

        self._bar_cache = BarCache(
            cache_dir,
            max_entries=self.MAX_BAR_ENTRIES,
            ttl_for=lambda tf: (
                HIST_SEGMENT_TTL_SECONDS
                if tf == self.ARCHIVE_TIMEFRAME
                else TIMEFRAME_TTLS.get(tf, self.BAR_CACHE_SECONDS)
            ),
            format_version=self.CRYPTO_BAR_CACHE_VERSION,
        )
        self._bfx_windows: "OrderedDict[Tuple[str, str], List[Tuple[int, int, List[Bar]]]]" = OrderedDict()
        self._bfx_windows_lock = threading.Lock()
        self._refresh_pool: Optional[ThreadPoolExecutor] = None
        self._refresh_pool_lock = threading.Lock()
        self._client: Optional[httpx.Client] = None
        self._client_lock = threading.Lock()

        self.quote_listeners: List[Callable[[Quote], None]] = []
        self.trade_listeners: List[Callable[[Trade], None]] = []
        self.bar_listeners: List[Callable[[str, Bar], None]] = []
        self.depth_listeners: List[Callable[[str, Dict[str, Any]], None]] = []

        self._http_errors = {"count": 0, "consecutive": 0, "last_ts": 0.0}
        self._http_errors_lock = threading.Lock()

    # -- HTTP client ------------------------------------------------------
    def _get_client(self) -> httpx.Client:
        with self._client_lock:
            if self._client is None or self._client.is_closed:
                self._client = httpx.Client(
                    headers={
                        "User-Agent": "SchwabTraderHub/1.0",
                        "Accept": "application/json",
                    },
                    timeout=httpx.Timeout(connect=2.0, read=3.0, write=2.0, pool=4.0),
                    limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
                )
            return self._client

    @staticmethod
    def _coinbase_product(symbol: str) -> str:
        """Map canonical ``BTC-USD`` / ``BTC-USDT`` / ``BTC-USDC`` to Coinbase spot ``BTC-USD``."""
        upper = symbol.upper().replace("/", "-")
        for stable in ("-USDT", "-USDC"):
            if upper.endswith(stable):
                return f"{upper[:-len(stable)]}-USD"
        return upper

    # -- introspection ----------------------------------------------------
    @property
    def symbols(self) -> List[str]:
        with self._lock:
            return sorted(self._catalog | set(self._active) | set(self._on_demand))

    def activate(self, symbol: str) -> None:
        ref = resolve_symbol(symbol)
        if ref is None:
            return
        with self._lock:
            self._active[ref.symbol] = time.time()

    def deactivate(self, symbol: str) -> None:
        ref = resolve_symbol(symbol)
        if ref is None:
            return
        with self._lock:
            self._active.pop(ref.symbol, None)

    def _touch(self, symbol: str) -> None:
        if symbol in self._active:
            return
        with self._lock:
            self._on_demand[symbol] = time.time()

    # -- listeners --------------------------------------------------------
    def subscribe_quote(self, callback: Callable[[Quote], None]) -> None:
        self.quote_listeners.append(callback)

    def subscribe_trade(self, callback: Callable[[Trade], None]) -> None:
        self.trade_listeners.append(callback)

    def subscribe_bar(self, callback: Callable[[str, Bar], None]) -> None:
        self.bar_listeners.append(callback)

    def subscribe_depth(self, callback: Callable[[str, Dict[str, Any]], None]) -> None:
        self.depth_listeners.append(callback)

    # -- public data access -----------------------------------------------
    def get_order_book(self, symbol: str) -> Optional[Dict[str, Any]]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return None
        self._touch(ref.symbol)
        with self._lock:
            cached = self._latest_books.get(ref.symbol)
            book_fetched_at = self._book_fetched_at.get(ref.symbol, 0.0)
        if cached and time.time() - book_fetched_at < self.CACHE_SECONDS * 2:
            return dict(cached)
        if not self._enabled:
            return dict(cached) if cached else None
        self._fetch_and_store(ref.symbol, include_depth=True, include_trades=False)
        with self._lock:
            fresh = self._latest_books.get(ref.symbol)
            return dict(fresh) if fresh else (dict(cached) if cached else None)

    def get_recent_trades(self, symbol: str) -> List[Trade]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return []
        self._touch(ref.symbol)
        with self._lock:
            buf = self._recent_trades.get(ref.symbol)
            trades_fetched_at = self._trades_fetched_at.get(ref.symbol, 0.0)
            if buf and time.time() - trades_fetched_at < self.CACHE_SECONDS * 2:
                return [t.model_copy(deep=True) for t in buf]
        if not self._enabled:
            return [t.model_copy(deep=True) for t in buf] if buf else []
        self._fetch_and_store(ref.symbol, include_depth=False, include_trades=True)
        with self._lock:
            buf = self._recent_trades.get(ref.symbol)
            return [t.model_copy(deep=True) for t in buf] if buf else []

    def get_daily_stats(self, symbol: str) -> Dict[str, float]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return {}
        with self._lock:
            stats = self._daily_stats.get(ref.symbol)
            return dict(stats) if stats else {}

    def ensure_daily_stats(
        self, symbols: Optional[List[str]] = None, market: Optional[str] = None
    ) -> None:
        if not self._enabled:
            return
        targets = list(symbols or self._catalog)
        now = time.time()
        with self._lock:
            stale = [
                sym for sym in targets
                if not self._is_coinbase_unsupported(sym)
                and (
                    sym not in self._stats_fetched_at
                    or (now - self._stats_fetched_at[sym] >= self.STATS_TTL_SECONDS)
                )
            ]
        if not stale:
            return
        if len(stale) == 1:
            try:
                self._refresh_stats_only(stale[0])
            except Exception:
                pass
            return
        pool = ThreadPoolExecutor(
            max_workers=min(self.POLL_CONCURRENCY, len(stale)),
            thread_name_prefix="crypto-stats",
        )
        try:
            futures = [pool.submit(self._refresh_stats_only, sym) for sym in stale]
            for fut in futures:
                try:
                    fut.result(timeout=6.0)
                except Exception:
                    pass
        finally:
            pool.shutdown(wait=False, cancel_futures=True)

    def _refresh_stats_only(self, symbol: str) -> None:
        cb_id = self._coinbase_product(symbol)
        client = self._get_client()
        resp = client.get(f"{self.COINBASE_BASE}/products/{cb_id}/stats")
        if resp.status_code == 404:
            # Avoid hammering Coinbase /stats every poll for unsupported pairs (e.g. BNB-USD).
            with self._lock:
                self._stats_fetched_at[symbol] = time.time()
                self._coinbase_unsupported_at[symbol] = time.time()
            return
        if resp.status_code != 200:
            return
        payload = resp.json()
        try:
            open_p = float(payload.get("open") or 0)
            high_p = float(payload.get("high") or 0)
            low_p = float(payload.get("low") or 0)
            last_p = float(payload.get("last") or 0)
            vol = float(payload.get("volume") or 0)
        except (TypeError, ValueError):
            return
        with self._lock:
            self._stats_fetched_at[symbol] = time.time()
            self._daily_stats[symbol] = {
                "prev_close": open_p,
                "day_open": open_p,
                "day_high": high_p,
                "day_low": low_p,
                "last": last_p,
                "volume": vol,
            }

    def get_latest_quote(self, symbol: str) -> Optional[Quote]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return None
        self._touch(ref.symbol)
        with self._lock:
            cached = self.latest_quotes.get(ref.symbol)
            fetched_at = self._fetched_at.get(ref.symbol, 0.0)
        if cached is not None and time.time() - fetched_at < self.CACHE_SECONDS:
            return cached
        if not self._enabled:
            return cached
        quote, _, _ = self._fetch_and_store(ref.symbol, include_depth=False, include_trades=False)
        return quote or cached

    # -- live fetch internals ---------------------------------------------
    def _is_coinbase_unsupported(self, symbol: str) -> bool:
        with self._lock:
            ts = self._coinbase_unsupported_at.get(symbol, 0.0)
        return ts > 0 and (time.time() - ts < self.UNSUPPORTED_TTL_SECONDS)

    def _fetch_yahoo_fallback(self, symbol: str) -> Optional[Quote]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return None
        meta = YahooFinanceAdapter.fetch_meta(ref.symbol)
        if not meta:
            return None
        price = None
        for key in ("regularMarketPrice", "previousClose", "chartPreviousClose"):
            val = meta.get(key)
            if isinstance(val, (int, float)) and val > 0:
                price = float(val)
                break
        if price is None:
            return None
        prev_raw = meta.get("previousClose") or meta.get("chartPreviousClose")
        prev_close = float(prev_raw) if isinstance(prev_raw, (int, float)) else None
        trade_time = meta.get("regularMarketTime")
        stamp = (
            datetime.fromtimestamp(float(trade_time), tz=timezone.utc)
            if isinstance(trade_time, (int, float)) and trade_time > 0
            else utc_now()
        )
        vol = meta.get("regularMarketVolume")
        quote = Quote(
            symbol=ref.symbol,
            bid=0.0,
            ask=0.0,
            last=price,
            volume=int(vol) if isinstance(vol, (int, float)) else 0,
            timestamp=stamp,
            market=ref.market.code,
            currency=ref.market.currency,
            prev_close=prev_close,
            day_high=float(meta["regularMarketDayHigh"])
            if isinstance(meta.get("regularMarketDayHigh"), (int, float))
            else None,
            day_low=float(meta["regularMarketDayLow"])
            if isinstance(meta.get("regularMarketDayLow"), (int, float))
            else None,
            source="yahoo",
            book_available=False,
            **freshness_updates(stamp, ref.market),
        )
        with self._lock:
            self.latest_quotes[ref.symbol] = quote
            self.last_trade_prices[ref.symbol] = price
            self._fetched_at[ref.symbol] = time.time()
        return quote

    def _fetch_and_store(
        self,
        symbol: str,
        *,
        include_depth: bool = True,
        include_trades: bool = True,
    ) -> Tuple[Optional[Quote], Optional[Dict[str, Any]], List[Trade]]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return None, None, []
        sym = ref.symbol

        if self._is_coinbase_unsupported(sym):
            return self._fetch_yahoo_fallback(sym), None, []

        cb_id = self._coinbase_product(sym)
        client = self._get_client()
        now = time.time()

        try:
            with self._lock:
                stats_stale = (
                    sym not in self._stats_fetched_at
                    or now - self._stats_fetched_at[sym] >= self.STATS_TTL_SECONDS
                )
            if stats_stale:
                self._refresh_stats_only(sym)

            ticker_resp = client.get(f"{self.COINBASE_BASE}/products/{cb_id}/ticker")
            if ticker_resp.status_code == 404:
                with self._lock:
                    self._coinbase_unsupported_at[sym] = now
                return self._fetch_yahoo_fallback(sym), None, []
            ticker_resp.raise_for_status()
            tk = ticker_resp.json()

            price = float(tk.get("price") or 0)
            bid = float(tk.get("bid") or 0)
            ask = float(tk.get("ask") or 0)
            size = float(tk.get("size") or 0)
            vol = float(tk.get("volume") or 0)
            stamp = _parse_alpaca_timestamp(tk.get("time"))

            depth_payload: Optional[Dict[str, Any]] = None
            with self._lock:
                prev_quote = self.latest_quotes.get(sym)
            bid_size: Optional[float] = prev_quote.bid_size if prev_quote is not None else None
            ask_size: Optional[float] = prev_quote.ask_size if prev_quote is not None else None

            if include_depth:
                book_resp = client.get(
                    f"{self.COINBASE_BASE}/products/{cb_id}/book",
                    params={"level": "2"},
                )
                if book_resp.status_code == 200:
                    bk = book_resp.json()
                    bids = [
                        [str(row[0]), str(row[1])]
                        for row in (bk.get("bids") or [])[: self.DEPTH_LEVELS]
                        if len(row) >= 2 and float(row[1]) > 0
                    ]
                    asks = [
                        [str(row[0]), str(row[1])]
                        for row in (bk.get("asks") or [])[: self.DEPTH_LEVELS]
                        if len(row) >= 2 and float(row[1]) > 0
                    ]
                    if bids:
                        bid = float(bids[0][0])
                        bid_size = float(bids[0][1])
                    if asks:
                        ask = float(asks[0][0])
                        ask_size = float(asks[0][1])
                    depth_payload = {
                        "symbol": sym,
                        "bids": bids,
                        "asks": asks,
                        "ts": int(time.time() * 1000),
                    }

            if price <= 0 and bid > 0 and ask > 0:
                price = (bid + ask) / 2.0
            if price <= 0:
                return None, None, []

            with self._lock:
                stats = dict(self._daily_stats.get(sym) or {})

            quote = Quote(
                symbol=sym,
                bid=bid if bid > 0 else 0.0,
                ask=ask if ask > 0 else 0.0,
                bid_size=bid_size,
                ask_size=ask_size,
                last=price,
                volume=int(vol) if vol > 0 else 0,
                timestamp=stamp,
                market=ref.market.code,
                currency=ref.market.currency,
                prev_close=stats.get("prev_close") or None,
                day_high=stats.get("day_high") or None,
                day_low=stats.get("day_low") or None,
                source="coinbase",
                book_available=bool(bid > 0 and ask > 0 and bid <= ask),
                **freshness_updates(stamp, ref.market),
            )

            new_trades: List[Trade] = []
            if include_trades:
                tr_resp = client.get(
                    f"{self.COINBASE_BASE}/products/{cb_id}/trades",
                    params={"limit": "25"},
                )
                if tr_resp.status_code == 200:
                    raw_trades = tr_resp.json() or []
                    with self._lock:
                        seen = self._seen_trade_ids.setdefault(sym, deque(maxlen=200))
                        buf = self._recent_trades.setdefault(
                            sym, deque(maxlen=self.MAX_RECENT_TRADES)
                        )
                        seen_set = set(seen)
                        # Coinbase returns newest first; process oldest -> newest when emitting.
                        parsed_batch: List[Trade] = []
                        for item in reversed(raw_trades):
                            tid = str(item.get("trade_id") or "")
                            if not tid or tid in seen_set:
                                continue
                            try:
                                t_price = float(item.get("price") or 0)
                                t_qty = float(item.get("size") or 0)
                            except (TypeError, ValueError):
                                continue
                            if t_price <= 0 or t_qty <= 0:
                                continue
                            # Coinbase ``side`` is the resting maker side:
                            # maker="sell" => taker lifted ask (BUY).
                            maker_side = str(item.get("side") or "").lower()
                            taker_side = OrderSide.BUY if maker_side == "sell" else OrderSide.SELL
                            t_obj = Trade(
                                trade_id=tid,
                                order_id=f"mkt_{tid}",
                                symbol=sym,
                                side=taker_side,
                                price=t_price,
                                quantity=t_qty,
                                timestamp=_parse_alpaca_timestamp(item.get("time")),
                                market=ref.market.code,
                                currency=ref.market.currency,
                                fx_rate=1.0,
                            )
                            seen.append(tid)
                            seen_set.add(tid)
                            buf.appendleft(t_obj)
                            parsed_batch.append(t_obj)
                        new_trades = parsed_batch

            with self._lock:
                self.latest_quotes[sym] = quote
                self.last_trade_prices[sym] = price
                now_done = time.time()
                self._fetched_at[sym] = now_done
                if depth_payload is not None:
                    self._latest_books[sym] = depth_payload
                    self._book_fetched_at[sym] = now_done
                if include_trades:
                    self._trades_fetched_at[sym] = now_done
            with self._http_errors_lock:
                self._http_errors["consecutive"] = 0

            self._update_live_bar(sym, price, size, stamp)
            return quote, depth_payload, new_trades

        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code if exc.response is not None else 0
            now_err = time.time()
            with self._http_errors_lock:
                self._http_errors["count"] += 1
                self._http_errors["consecutive"] += 1
                self._http_errors["last_ts"] = now_err
            if status == 429:
                with self._lock:
                    self._backoff_until = max(self._backoff_until, now_err + 10.0)
            logger.warning("CryptoFeed HTTP %s for %s: %s", status, sym, exc)
            return self._fetch_yahoo_fallback(sym), None, []
        except Exception as exc:
            with self._http_errors_lock:
                self._http_errors["count"] += 1
                self._http_errors["consecutive"] += 1
                self._http_errors["last_ts"] = time.time()
            logger.warning("CryptoFeed error for %s: %s", sym, exc)
            return None, None, []

    def _update_live_bar(
        self, symbol: str, price: float, size: float, stamp: datetime
    ) -> None:
        bucket = int(stamp.timestamp()) // 60 * 60
        with self._lock:
            prev = self._live_bars.get(symbol)
            if prev is not None and prev.time == bucket:
                bar = Bar(
                    time=bucket,
                    open=prev.open,
                    high=max(prev.high, price),
                    low=min(prev.low, price),
                    close=price,
                    volume=round(prev.volume + max(size, 0.0), 6),
                )
            else:
                bar = Bar(
                    time=bucket,
                    open=price,
                    high=price,
                    low=price,
                    close=price,
                    volume=round(max(size, 0.0), 6),
                )
            self._live_bars[symbol] = bar
        notify_listeners(self.bar_listeners, "crypto-bar", symbol, bar)

    # -- bars (Coinbase Exchange native candles -> shared BarCache, Yahoo fallback) --
    def _fetch_coinbase_candles(
        self,
        symbol: str,
        timeframe: str,
        *,
        start_ts: Optional[int] = None,
        end_ts: Optional[int] = None,
        target_bars: int = 300,
    ) -> List[Bar]:
        """Fetch OHLCV candles from Coinbase Exchange with bounded multi-page walk.

        Falls back cleanly to ``[]`` for unsupported pairs (404), non-native
        coarse buckets (``1wk`` / ``1mo``), or transient errors so callers can
        fall back to Yahoo Finance transparently.
        """
        tf = timeframe.lower()
        step = self.COINBASE_GRANULARITIES.get(tf)
        if step is None or not self._enabled or self._is_coinbase_unsupported(symbol):
            return []
        with self._lock:
            if time.time() < self._backoff_until:
                return []

        cb_id = self._coinbase_product(symbol)
        client = self._get_client()
        cursor_end = int(end_ts) if end_ts is not None else int(time.time())
        needed_raw = target_bars * 4 if tf == "4h" else target_bars
        max_pages = max(1, min(7, (needed_raw + self.COINBASE_MAX_CANDLES - 1) // self.COINBASE_MAX_CANDLES))
        floor_ts = int(start_ts) if start_ts is not None else max(
            0, cursor_end - step * self.COINBASE_MAX_CANDLES * max_pages
        )

        by_time: Dict[int, Bar] = {}
        pages_left = max_pages
        while pages_left > 0 and cursor_end > floor_ts:
            pages_left -= 1
            win_start = max(floor_ts, cursor_end - step * self.COINBASE_MAX_CANDLES)
            start_iso = datetime.fromtimestamp(win_start, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            end_iso = datetime.fromtimestamp(cursor_end, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            try:
                resp = client.get(
                    f"{self.COINBASE_BASE}/products/{cb_id}/candles",
                    params={
                        "granularity": str(step),
                        "start": start_iso,
                        "end": end_iso,
                    },
                )
            except Exception as exc:
                logger.warning("Coinbase candles request failed for %s (%s): %s", symbol, tf, exc)
                break

            if resp.status_code == 404:
                with self._lock:
                    self._coinbase_unsupported_at[symbol] = time.time()
                return []
            if resp.status_code == 429:
                with self._lock:
                    self._backoff_until = max(self._backoff_until, time.time() + 10.0)
                break
            if resp.status_code != 200:
                break

            rows = resp.json() or []
            if not isinstance(rows, list) or not rows:
                break

            oldest_seen = cursor_end
            for row in rows:
                if not isinstance(row, (list, tuple)) or len(row) < 6:
                    continue
                try:
                    t_sec = int(row[0])
                    low_p = float(row[1])
                    high_p = float(row[2])
                    open_p = float(row[3])
                    close_p = float(row[4])
                    vol = float(row[5])
                except (TypeError, ValueError):
                    continue
                if t_sec <= 0 or close_p <= 0:
                    continue
                if end_ts is not None and t_sec >= end_ts:
                    continue
                prec = YahooFinanceAdapter._bar_decimals(close_p)
                by_time[t_sec] = Bar(
                    time=t_sec,
                    open=round(open_p, prec),
                    high=round(high_p, prec),
                    low=round(low_p, prec),
                    close=round(close_p, prec),
                    volume=round(max(vol, 0.0), 6),
                )
                if t_sec < oldest_seen:
                    oldest_seen = t_sec

            if oldest_seen <= floor_ts or len(rows) < self.COINBASE_MAX_CANDLES // 2:
                break
            cursor_end = oldest_seen - 1

        if not by_time:
            return []

        bars = [by_time[t] for t in sorted(by_time)]
        if tf == "4h":
            bars = YahooFinanceAdapter._aggregate_bars(
                bars,
                bucket_seconds=14400,
                tz=ZoneInfo("UTC"),
                session_open_seconds=0,
            )
            if end_ts is not None:
                bars = [b for b in bars if b.time < end_ts]
        return bars[-target_bars:] if len(bars) > target_bars else bars

    def _refresh_pool_executor(self) -> Optional[ThreadPoolExecutor]:
        with self._refresh_pool_lock:
            if self._stopped:
                return None
            if self._refresh_pool is None:
                self._refresh_pool = ThreadPoolExecutor(
                    max_workers=1, thread_name_prefix="crypto-bars"
                )
            return self._refresh_pool

    def _fetch_bitfinex_intraday_slice(
        self, symbol: str, timeframe: str, before: int, limit_needed: int
    ) -> List[Bar]:
        """Slice historical 1h/4h bars < ``before`` from cached 5,000-bar Bitfinex chunks."""
        if not self._enabled or limit_needed <= 0 or timeframe not in ("1h", "4h"):
            return []
        key = (symbol.upper(), timeframe.lower())
        with self._bfx_windows_lock:
            chunks = self._bfx_windows.get(key, [])
            for chunk_floor, chunk_end, chunk_bars in chunks:
                if chunk_floor <= before <= chunk_end:
                    sliced = [b for b in chunk_bars if b.time < before]
                    if len(sliced) >= limit_needed or chunk_floor == 0:
                        self._bfx_windows.move_to_end(key)
                        return sliced[-limit_needed:]

        # Cold miss for this time horizon: pull up to 5,000 bars (~2.3y on 4h / ~208d on 1h).
        fetched = CryptoHistoryAdapter.fetch_bitfinex_candles(
            symbol,
            timeframe,
            end_ms=(int(before) - 1) * 1000,
            limit=CryptoHistoryAdapter.MAX_BITFINEX_LIMIT,
        )
        if not fetched:
            return []
        filtered = [b for b in fetched if b.time < before]
        chunk_floor = (
            int(filtered[0].time)
            if filtered and len(fetched) >= CryptoHistoryAdapter.MAX_BITFINEX_LIMIT
            else 0
        )
        with self._bfx_windows_lock:
            chunks = self._bfx_windows.setdefault(key, [])
            chunks.append((chunk_floor, int(before), filtered))
            # Keep bounded window list per pair/timeframe; newest fetched tail stays last.
            if len(chunks) > 12:
                del chunks[:-12]
            self._bfx_windows.move_to_end(key)
            while len(self._bfx_windows) > self.MAX_BFX_WINDOW_CACHE:
                self._bfx_windows.popitem(last=False)
        return filtered[-limit_needed:]

    def _fetch_coarse_bars(self, symbol: str, timeframe: str) -> Optional[List[Bar]]:
        """Build 10–16+ year crypto daily series and derive 1wk/1mo from it."""
        tf = timeframe.lower()
        daily_entry = self._bar_cache.get(symbol, "1d")
        if tf != "1d" and daily_entry and daily_entry.bars and self._bar_cache.is_fresh(daily_entry, "1d"):
            agg = CryptoHistoryAdapter.aggregate_utc_bars(daily_entry.bars, tf)
            if agg:
                self._bar_cache.put(symbol, tf, agg)
                return agg

        archive_entry = self._bar_cache.get(symbol, self.ARCHIVE_TIMEFRAME)
        daily_bars: List[Bar] = []
        if archive_entry and archive_entry.bars and self._bar_cache.is_fresh(archive_entry, self.ARCHIVE_TIMEFRAME):
            # Archive holds inception..recent (~7d TTL): only refresh live spot tail.
            cb_tail = self._fetch_coinbase_candles(symbol, "1d", target_bars=30)
            yahoo_tail: List[Bar] = []
            if not cb_tail:
                yahoo_tail = CryptoHistoryAdapter.fetch_yahoo_daily(symbol, lookback_days=45)
            daily_bars = CryptoHistoryAdapter.merge_daily_bars(archive_entry.bars, yahoo_tail, cb_tail)
        else:
            cb_bars = self._fetch_coinbase_candles(symbol, "1d", target_bars=600)
            daily_bars = CryptoHistoryAdapter.fetch_full_daily_history(symbol, coinbase_bars=cb_bars)
            if daily_bars:
                self._bar_cache.put(symbol, self.ARCHIVE_TIMEFRAME, daily_bars)

        if not daily_bars:
            return None

        self._bar_cache.put(symbol, "1d", daily_bars)
        if tf == "1d":
            return daily_bars
        agg = CryptoHistoryAdapter.aggregate_utc_bars(daily_bars, tf)
        if agg:
            self._bar_cache.put(symbol, tf, agg)
            return agg
        return None

    def _fetch_bars(self, symbol: str, timeframe: str) -> Optional[List[Bar]]:
        try:
            ref = resolve_symbol(symbol)
            if ref is None:
                return None
            tf = timeframe.lower()
            if tf in ("1d", "1wk", "1mo"):
                bars = self._fetch_coarse_bars(ref.symbol, tf)
                if bars:
                    return bars
                return None
            bars = self._fetch_coinbase_candles(ref.symbol, tf, target_bars=600)
            if not bars:
                tz = ZoneInfo(ref.market.timezone)
                bars = YahooFinanceAdapter.fetch_bars(ref.symbol, timeframe=tf, tz=tz)
            if bars:
                self._bar_cache.put(ref.symbol, tf, bars)
                return bars
            return None
        except Exception as exc:
            logger.warning("Crypto bars failed for %s (%s): %s", symbol, timeframe, exc)
            self._bar_cache.cool_down(symbol, timeframe)
            return None
        finally:
            self._bar_cache.end_refresh(symbol, timeframe)

    def _fetch_cold_bars(self, symbol: str, timeframe: str) -> Optional[List[Bar]]:
        if not self._bar_cache.begin_refresh(symbol, timeframe):
            self._bar_cache.wait_for_refresh(symbol, timeframe, timeout=8.5)
            entry = self._bar_cache.get(symbol, timeframe)
            return entry.bars if entry else None
        return self._fetch_bars(symbol, timeframe)

    def _schedule_refresh(self, symbol: str, timeframe: str) -> None:
        if not self._enabled or self._stopped or self._bar_cache.is_cooling(symbol, timeframe):
            return
        pool = self._refresh_pool_executor()
        if pool is None:
            return
        if not self._bar_cache.begin_refresh(symbol, timeframe):
            return
        try:
            pool.submit(self._fetch_bars, symbol, timeframe)
        except RuntimeError:
            self._bar_cache.end_refresh(symbol, timeframe)

    def get_bars_with_meta(
        self, symbol: str, timeframe: str = "15m"
    ) -> Tuple[List[Bar], float]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return [], 0.0
        self._touch(ref.symbol)
        tf = timeframe.lower()
        entry = self._bar_cache.get(ref.symbol, tf)
        if entry:
            if not self._bar_cache.is_fresh(entry, tf):
                self._schedule_refresh(ref.symbol, tf)
            return entry.bars, entry.fetched_at
        if self._enabled and not self._bar_cache.is_cooling(ref.symbol, tf):
            bars = self._fetch_cold_bars(ref.symbol, tf)
            if bars:
                return bars, self._bar_cache.fetched_at_of(ref.symbol, tf)
        return [], 0.0

    def get_bars(self, symbol: str, timeframe: str = "15m") -> List[Bar]:
        bars, _ = self.get_bars_with_meta(symbol, timeframe)
        return bars

    def get_historical_bars(self, symbol: str) -> List[Bar]:
        return self.get_bars(symbol, timeframe="1m")

    def get_historical_segment(
        self, symbol: str, timeframe: str, before: int
    ) -> Tuple[List[Bar], float, bool]:
        ref = resolve_symbol(symbol)
        if ref is None:
            return [], 0.0, False
        tf = timeframe.lower()
        page_size = HIST_PAGE_BARS.get(tf, HIST_SEGMENT_BARS)
        seg_tf = self._bar_cache.hist_timeframe(tf, before)
        entry = self._bar_cache.get(ref.symbol, seg_tf)
        if entry:
            return entry.bars, entry.fetched_at, len(entry.bars) >= page_size
        if not self._enabled or self._bar_cache.is_cooling(ref.symbol, seg_tf):
            return [], 0.0, False
        if not self._bar_cache.begin_refresh(ref.symbol, seg_tf):
            self._bar_cache.wait_for_refresh(ref.symbol, seg_tf)
            entry = self._bar_cache.get(ref.symbol, seg_tf)
            if entry:
                return entry.bars, entry.fetched_at, len(entry.bars) >= page_size
            return [], 0.0, False
        try:
            bars: List[Bar] = []
            now_sec = int(time.time())

            def _merge_sorted(older: List[Bar], newer: List[Bar]) -> List[Bar]:
                if not older:
                    return list(newer)
                if not newer:
                    return list(older)
                by_t = {b.time: b for b in older}
                for b in newer:
                    by_t[b.time] = b
                return [by_t[t] for t in sorted(by_t)]

            # Beyond the fresh ~100d 4h window, Bitfinex serves 5,000 native 4h
            # candles (~2.3y) per call instead of 67 Coinbase 1h requests,
            # keeping deep 10y+ 4h paging fast and free of Coinbase 429 bursts.
            if tf == "4h" and before < now_sec - 105 * 86400:
                bars = self._fetch_bitfinex_intraday_slice(ref.symbol, tf, before, page_size)
                if len(bars) < page_size:
                    cb_cursor = bars[0].time if bars else before
                    cb_bars = self._fetch_coinbase_candles(
                        ref.symbol,
                        tf,
                        start_ts=0,
                        end_ts=cb_cursor,
                        target_bars=page_size - len(bars),
                    )
                    bars = _merge_sorted(cb_bars, bars)
            else:
                cb_bars = self._fetch_coinbase_candles(
                    ref.symbol,
                    tf,
                    start_ts=0,
                    end_ts=before,
                    target_bars=page_size,
                )
                bars = cb_bars
                if tf in ("1h", "4h") and len(cb_bars) < page_size:
                    bfx_cursor = cb_bars[0].time if cb_bars else before
                    older_bfx = self._fetch_bitfinex_intraday_slice(
                        ref.symbol, tf, bfx_cursor, page_size - len(cb_bars)
                    )
                    bars = _merge_sorted(older_bfx, cb_bars)
            if not bars:
                tz = ZoneInfo(ref.market.timezone)
                span_days = TIMEFRAME_SPAN_DAYS.get(tf)
                oldest_allowed = now_sec - span_days * 86400 if span_days else 0
                period1 = max(0, before - HIST_PAGE_SPAN_SECONDS)
                if oldest_allowed and period1 < oldest_allowed:
                    period1 = oldest_allowed
                bars = YahooFinanceAdapter.fetch_bars(
                    ref.symbol, timeframe=tf, tz=tz, period1=period1, period2=before
                )
            bars = [b for b in bars if b.time < before]
            if len(bars) > page_size:
                bars = bars[-page_size:]
            if not bars:
                self._bar_cache.cool_down(ref.symbol, seg_tf)
                return [], 0.0, False
            self._bar_cache.put(ref.symbol, seg_tf, bars)
            fetched = self._bar_cache.fetched_at_of(ref.symbol, seg_tf)
            return bars, fetched, len(bars) >= page_size
        except Exception as exc:
            logger.warning("Crypto hist segment failed for %s: %s", ref.symbol, exc)
            self._bar_cache.cool_down(ref.symbol, seg_tf)
            return [], 0.0, False
        finally:
            self._bar_cache.end_refresh(ref.symbol, seg_tf)

    # -- async polling loop -----------------------------------------------
    async def start(self) -> None:
        if self._running or not self._enabled:
            return
        self._stopped = False
        self._running = True
        self._task = asyncio.create_task(self._poll_loop(), name="crypto-poll-loop")

    async def stop(self) -> None:
        self._stopped = True
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        with self._refresh_pool_lock:
            pool, self._refresh_pool = self._refresh_pool, None
        if pool is not None:
            pool.shutdown(wait=False, cancel_futures=True)
        with self._client_lock:
            cli, self._client = self._client, None
        if cli is not None:
            try:
                cli.close()
            except Exception:
                pass

    def health(self) -> Dict[str, Any]:
        with self._lock:
            watching = len(set(self._active) | set(self._on_demand))
        with self._http_errors_lock:
            http_errors = dict(self._http_errors)
        return {
            "provider": "coinbase",
            "enabled": bool(self._enabled),
            "running": bool(self._running),
            "watching": watching,
            "http_errors": http_errors,
            "archive": CryptoHistoryAdapter.archive_stats(),
        }

    def _pick_watched(self) -> Tuple[List[str], set]:
        now = time.time()
        with self._lock:
            self._on_demand = {
                sym: ts
                for sym, ts in self._on_demand.items()
                if now - ts < self.ON_DEMAND_TTL
            }
            active_set = set(self._active)
            all_watched = sorted(active_set | set(self._on_demand))
            return all_watched, active_set

    async def _poll_loop(self) -> None:
        while self._running:
            try:
                now = time.time()
                with self._lock:
                    backoff = self._backoff_until
                if backoff > now:
                    await asyncio.sleep(min(backoff - now, 10.0))
                    continue

                watched, active_set = self._pick_watched()
                if not watched:
                    await asyncio.sleep(self.IDLE_POLL_SECONDS)
                    continue

                due_watched: List[str] = []
                for sym in watched:
                    if sym in active_set:
                        due_watched.append(sym)
                    else:
                        last_od = self._on_demand_polled_at.get(sym, 0.0)
                        if now - last_od >= 6.0:
                            due_watched.append(sym)
                            self._on_demand_polled_at[sym] = now

                if not due_watched:
                    await asyncio.sleep(self.POLL_SECONDS)
                    continue

                sem = asyncio.Semaphore(self.POLL_CONCURRENCY)

                async def _poll_one(sym: str):
                    is_sticky = sym in active_set
                    with self._lock:
                        was_seeded = sym in self._seen_trade_ids
                    async with sem:
                        quote, depth, new_trades = await asyncio.to_thread(
                            self._fetch_and_store,
                            sym,
                            include_depth=is_sticky,
                            include_trades=is_sticky,
                        )
                        return quote, depth, (new_trades if was_seeded else [])

                results = await asyncio.gather(
                    *(_poll_one(sym) for sym in due_watched),
                    return_exceptions=True,
                )
                for res in results:
                    if isinstance(res, BaseException):
                        logger.warning("Crypto poll item failed: %s", res)
                        continue
                    quote, depth, new_trades = res
                    if isinstance(quote, Quote):
                        notify_listeners(self.quote_listeners, "crypto-quote", quote)
                    if isinstance(depth, dict):
                        notify_listeners(
                            self.depth_listeners, "crypto-depth", depth["symbol"], depth
                        )
                    for trade in new_trades:
                        notify_listeners(self.trade_listeners, "crypto-trade", trade)

                await asyncio.sleep(self.POLL_SECONDS if active_set else 6.0)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Crypto poll loop error: %s", exc)
                await asyncio.sleep(self.IDLE_POLL_SECONDS)
