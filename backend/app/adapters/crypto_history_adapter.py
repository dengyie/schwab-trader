"""Deep multi-source historical bar adapter for 24/7 CRYPTO spot pairs.

Stitches full inception-to-present OHLCV history across complementary public
sources while preserving live exchange price fidelity at the right edge:

1. CoinCodex pre-exchange genesis archive (e.g. BTC 2010-07-17, LTC/XRP/DOGE 2013, ETH 2015)
2. Bitstamp early OHLCV exchange archive (BTC 2011-08-18, XRP 2017-01-01)
3. Bitfinex v2 native candles (5,000 bars/req for 1D / 4H / 1H, e.g. BTC/LTC 2013, ETH 2016-03)
4. Yahoo Finance full period1=0 history (consolidated USD index, 2014+ / 2017+)
5. Coinbase Exchange spot candles (authoritative live spot window & active bars)
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import httpx

from app.adapters.yahoo_adapter import YahooFinanceAdapter
from app.models.trading import Bar

logger = logging.getLogger(__name__)

# Earliest known public crypto pricing anchor (Mt.Gox BTC launch: 2010-07-17 UTC).
CRYPTO_GENESIS_EPOCH = 1279324800

_BITFINEX_TFS: Dict[str, str] = {
    "1d": "1D",
    "1h": "1h",
    "4h": "4h",
    "1wk": "1W",
    "1mo": "1M",
}

_BITSTAMP_PAIRS: Dict[str, str] = {
    "BTC": "btcusd",
    "ETH": "ethusd",
    "XRP": "xrpusd",
    "LTC": "ltcusd",
    "SOL": "solusd",
    "ADA": "adausd",
    "AVAX": "avaxusd",
    "LINK": "linkusd",
    "DOT": "dotusd",
    "DOGE": "dogeusd",
    "SUI": "suiusd",
}

# Yahoo Finance uses CoinMarketCap disambiguation IDs for a few newer listings.
_YAHOO_CRYPTO_ALIASES: Dict[str, str] = {
    "SUI-USD": "SUI20947-USD",
}


class CryptoHistoryAdapter:
    """Stateless-friendly multi-source archive fetcher with shared backoff guards."""

    BITFINEX_BASE = "https://api-pub.bitfinex.com/v2"
    BITSTAMP_BASE = "https://www.bitstamp.net/api/v2"
    COINCODEX_BASE = "https://coincodex.com/api/coincodex"

    BACKOFF_SECONDS = 30.0
    UNSUPPORTED_TTL_SECONDS = 3600.0
    MAX_BITFINEX_LIMIT = 5000
    MAX_BITSTAMP_LIMIT = 1000

    _lock = threading.RLock()
    _client: Optional[httpx.Client] = None
    _bitfinex_backoff_until: float = 0.0
    _coincodex_backoff_until: float = 0.0
    _bitstamp_backoff_until: float = 0.0
    _bitfinex_pair_cache: Dict[str, Optional[str]] = {}
    _bitfinex_pair_checked_at: Dict[str, float] = {}
    _bitstamp_unsupported_at: Dict[str, float] = {}

    @classmethod
    def get_client(cls) -> httpx.Client:
        with cls._lock:
            if cls._client is None or not isinstance(cls._client, httpx.Client) or cls._client.is_closed:
                cls._client = httpx.Client(
                    headers={
                        "User-Agent": "SchwabTraderHub/1.0",
                        "Accept": "application/json",
                    },
                    timeout=httpx.Timeout(connect=2.0, read=4.0, write=2.0, pool=4.0),
                    limits=httpx.Limits(max_keepalive_connections=8, max_connections=16),
                )
            return cls._client

    @classmethod
    def close_client(cls) -> None:
        with cls._lock:
            if cls._client is not None and not cls._client.is_closed:
                try:
                    cls._client.close()
                except Exception:
                    pass
                cls._client = None

    @staticmethod
    def base_asset(symbol: str) -> str:
        """Extract canonical uppercase base asset from ``BTC-USD`` / ``ETH/USDT``."""
        upper = symbol.upper().replace("/", "-").strip()
        for quote in ("-USDT", "-USDC", "-USD"):
            if upper.endswith(quote):
                return upper[: -len(quote)]
        return upper.split("-", 1)[0]

    @classmethod
    def bitfinex_candidates(cls, symbol: str) -> List[str]:
        base = cls.base_asset(symbol)
        if not base:
            return []
        if len(base) <= 3:
            return [f"t{base}USD", f"t{base}:USD"]
        return [f"t{base}:USD", f"t{base}USD"]

    @classmethod
    def _is_bitfinex_cooling(cls) -> bool:
        with cls._lock:
            return time.time() < cls._bitfinex_backoff_until

    @classmethod
    def _arm_bitfinex_backoff(cls, seconds: float = BACKOFF_SECONDS) -> None:
        with cls._lock:
            cls._bitfinex_backoff_until = max(cls._bitfinex_backoff_until, time.time() + seconds)

    @classmethod
    def _parse_bitfinex_rows(cls, rows: Sequence[object]) -> List[Bar]:
        bars_by_ts: Dict[int, Bar] = {}
        for row in rows:
            if not isinstance(row, (list, tuple)) or len(row) < 6:
                continue
            try:
                mts = int(row[0])
                open_p = float(row[1])
                close_p = float(row[2])
                high_p = float(row[3])
                low_p = float(row[4])
                vol = float(row[5])
            except (TypeError, ValueError):
                continue
            if mts <= 0 or close_p <= 0 or open_p <= 0:
                continue
            t_sec = mts // 1000
            hi = max(high_p, open_p, close_p)
            lo = min(low_p, open_p, close_p) if low_p > 0 else min(open_p, close_p)
            prec = YahooFinanceAdapter._bar_decimals(close_p)
            bars_by_ts[t_sec] = Bar(
                time=t_sec,
                open=round(open_p, prec),
                high=round(hi, prec),
                low=round(lo, prec),
                close=round(close_p, prec),
                volume=round(max(vol, 0.0), 6),
            )
        return [bars_by_ts[t] for t in sorted(bars_by_ts)]

    @classmethod
    def fetch_bitfinex_candles(
        cls,
        symbol: str,
        timeframe: str,
        *,
        start_ms: Optional[int] = None,
        end_ms: Optional[int] = None,
        limit: int = MAX_BITFINEX_LIMIT,
        client: Optional[httpx.Client] = None,
    ) -> List[Bar]:
        """Fetch OHLCV candles from Bitfinex v2 public API (no key required)."""
        tf_code = _BITFINEX_TFS.get(timeframe.lower())
        base = cls.base_asset(symbol)
        if not tf_code or not base or cls._is_bitfinex_cooling():
            return []

        now = time.time()
        with cls._lock:
            checked_at = cls._bitfinex_pair_checked_at.get(base, 0.0)
            cached_pair = cls._bitfinex_pair_cache.get(base)
            if checked_at and (now - checked_at) < cls.UNSUPPORTED_TTL_SECONDS:
                if cached_pair is None:
                    return []
                candidates = [cached_pair]
            else:
                candidates = cls.bitfinex_candidates(symbol)

        cli = client or cls.get_client()
        params: Dict[str, object] = {
            "limit": max(1, min(limit, cls.MAX_BITFINEX_LIMIT)),
            # Bitfinex sort=1 returns from inception when start is omitted, which would skip bars
            # right below end_ms once history exceeds limit; use descending (-1) unless walking forward.
            "sort": 1 if (start_ms is not None and end_ms is None) else -1,
        }
        if start_ms is not None:
            params["start"] = int(start_ms)
        if end_ms is not None:
            params["end"] = int(end_ms)

        for pair in candidates:
            try:
                resp = cli.get(f"{cls.BITFINEX_BASE}/candles/trade:{tf_code}:{pair}/hist", params=params)
            except Exception as exc:
                logger.warning("Bitfinex %s candles failed for %s: %s", timeframe, symbol, exc)
                return []

            if resp.status_code == 429:
                cls._arm_bitfinex_backoff()
                return []
            if resp.status_code != 200:
                continue

            try:
                payload = resp.json()
            except ValueError:
                continue

            if isinstance(payload, list) and payload and payload[0] == "error":
                # Bitfinex returns ["error", 11010, "ratelimit: error"] inside HTTP 200.
                cls._arm_bitfinex_backoff()
                return []

            if isinstance(payload, list) and payload:
                bars = cls._parse_bitfinex_rows(payload)
                if bars:
                    with cls._lock:
                        cls._bitfinex_pair_cache[base] = pair
                        cls._bitfinex_pair_checked_at[base] = time.time()
                    return bars

        # Only cache negative probe when neither start_ms nor end_ms constrained a known-sparse window.
        if start_ms is None and end_ms is None:
            with cls._lock:
                cls._bitfinex_pair_cache[base] = None
                cls._bitfinex_pair_checked_at[base] = time.time()
        return []

    @classmethod
    def fetch_bitstamp_daily(
        cls,
        symbol: str,
        *,
        start_ts: int = 1293840000,
        end_ts: Optional[int] = None,
        max_pages: int = 6,
        client: Optional[httpx.Client] = None,
    ) -> List[Bar]:
        """Fetch historical daily OHLCV from Bitstamp (BTC goes back to 2011-08-18)."""
        base = cls.base_asset(symbol)
        pair = _BITSTAMP_PAIRS.get(base)
        if not pair:
            return []
        now = time.time()
        with cls._lock:
            if now < cls._bitstamp_backoff_until:
                return []
            unsup = cls._bitstamp_unsupported_at.get(base, 0.0)
            if unsup and (now - unsup) < cls.UNSUPPORTED_TTL_SECONDS:
                return []

        cli = client or cls.get_client()
        cursor = int(start_ts)
        stop_at = int(end_ts) if end_ts is not None else int(now)
        by_day: Dict[int, Bar] = {}

        for _ in range(max(1, max_pages)):
            if cursor >= stop_at:
                break
            try:
                resp = cli.get(
                    f"{cls.BITSTAMP_BASE}/ohlc/{pair}/",
                    params={
                        "step": 86400,
                        "limit": cls.MAX_BITSTAMP_LIMIT,
                        "start": cursor,
                    },
                )
            except Exception as exc:
                logger.warning("Bitstamp daily fetch failed for %s: %s", symbol, exc)
                break

            if resp.status_code == 429:
                with cls._lock:
                    cls._bitstamp_backoff_until = time.time() + cls.BACKOFF_SECONDS
                break
            if resp.status_code == 404:
                with cls._lock:
                    cls._bitstamp_unsupported_at[base] = time.time()
                return []
            if resp.status_code != 200:
                break

            try:
                payload = resp.json() or {}
            except ValueError:
                break
            rows = (payload.get("data") or {}).get("ohlc") or []
            if not rows:
                break

            last_day = cursor
            for row in rows:
                try:
                    ts_sec = (int(row["timestamp"]) // 86400) * 86400
                    open_p = float(row["open"])
                    high_p = float(row["high"])
                    low_p = float(row["low"])
                    close_p = float(row["close"])
                    vol = float(row.get("volume", 0.0) or 0.0)
                except (KeyError, TypeError, ValueError):
                    continue
                if ts_sec <= 0 or close_p <= 0 or open_p <= 0:
                    continue
                hi = max(high_p, open_p, close_p)
                lo = min(low_p, open_p, close_p) if low_p > 0 else min(open_p, close_p)
                prec = YahooFinanceAdapter._bar_decimals(close_p)
                by_day[ts_sec] = Bar(
                    time=ts_sec,
                    open=round(open_p, prec),
                    high=round(hi, prec),
                    low=round(lo, prec),
                    close=round(close_p, prec),
                    volume=round(max(vol, 0.0), 6),
                )
                if ts_sec > last_day:
                    last_day = ts_sec

            if len(rows) < cls.MAX_BITSTAMP_LIMIT or last_day >= stop_at:
                break
            next_cursor = last_day + 86400
            if next_cursor <= cursor:
                break
            cursor = next_cursor

        return [by_day[t] for t in sorted(by_day)]

    @classmethod
    def fetch_yahoo_full_daily(
        cls,
        symbol: str,
        *,
        client: Optional[httpx.Client] = None,
    ) -> List[Bar]:
        """Fetch whole listed daily history from Yahoo Finance using explicit epoch bounds."""
        now_sec = int(time.time())
        yahoo_sym = YahooFinanceAdapter._yahoo_symbol(symbol)
        candidates = [yahoo_sym]
        alias = _YAHOO_CRYPTO_ALIASES.get(yahoo_sym)
        if alias and alias not in candidates:
            candidates.append(alias)

        for cand in candidates:
            bars = YahooFinanceAdapter.fetch_bars(
                cand,
                timeframe="1d",
                client=client,
                tz=timezone.utc,
                period1=0,
                period2=now_sec,
            )
            if bars:
                return cls.normalize_daily_bars(bars)
        return []

    @classmethod
    def fetch_coincodex_daily(
        cls,
        symbol: str,
        *,
        end_ts: Optional[int] = None,
        floor_ts: int = CRYPTO_GENESIS_EPOCH,
        max_slices: int = 6,
        client: Optional[httpx.Client] = None,
    ) -> List[Bar]:
        """Walk backwards from ``end_ts`` in 365-day slices for pre-exchange genesis prices.

        CoinCodex caps each response to 600 points, so 365-day windows preserve
        dense daily resolution back to 2010-07-17 (BTC) / 2013 (LTC/XRP/DOGE) /
        2015 (ETH) and stop after one empty slice for newer coins.
        """
        base = cls.base_asset(symbol)
        if not base:
            return []
        with cls._lock:
            if time.time() < cls._coincodex_backoff_until:
                return []

        cli = client or cls.get_client()
        cursor_end = (int(end_ts) if end_ts is not None else int(time.time()))
        cursor_end = (cursor_end // 86400) * 86400 + 86400
        grouped: Dict[int, List[Tuple[float, float]]] = {}

        for _ in range(max(1, max_slices)):
            if cursor_end <= floor_ts:
                break
            slice_start = max(floor_ts, cursor_end - 365 * 86400)
            start_iso = datetime.fromtimestamp(slice_start, tz=timezone.utc).strftime("%Y-%m-%d")
            end_iso = datetime.fromtimestamp(cursor_end, tz=timezone.utc).strftime("%Y-%m-%d")
            if start_iso >= end_iso:
                break

            try:
                resp = cli.get(f"{cls.COINCODEX_BASE}/get_coin_history/{base}/{start_iso}/{end_iso}/600")
            except Exception as exc:
                logger.warning("CoinCodex fetch failed for %s (%s..%s): %s", base, start_iso, end_iso, exc)
                break

            if resp.status_code == 429:
                with cls._lock:
                    cls._coincodex_backoff_until = time.time() + cls.BACKOFF_SECONDS
                break
            if resp.status_code != 200:
                break

            try:
                payload = resp.json() or {}
            except ValueError:
                break
            pts = payload.get(base) or []
            if not isinstance(pts, list) or not pts:
                break

            valid_count = 0
            for pt in pts:
                if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                    continue
                try:
                    ts_sec = int(float(pt[0]))
                    price = float(pt[1])
                    vol = float(pt[2]) if len(pt) > 2 and pt[2] is not None else 0.0
                except (TypeError, ValueError):
                    continue
                if ts_sec <= 0 or price <= 0:
                    continue
                day_ts = (ts_sec // 86400) * 86400
                grouped.setdefault(day_ts, []).append((price, max(vol, 0.0)))
                valid_count += 1

            if valid_count == 0:
                break
            cursor_end = slice_start

        bars: List[Bar] = []
        for day_ts in sorted(grouped):
            samples = grouped[day_ts]
            prices = [p for p, _ in samples]
            vols = [v for _, v in samples]
            o_p = prices[0]
            h_p = max(prices)
            l_p = min(prices)
            c_p = prices[-1]
            prec = YahooFinanceAdapter._bar_decimals(c_p)
            bars.append(
                Bar(
                    time=day_ts,
                    open=round(o_p, prec),
                    high=round(h_p, prec),
                    low=round(l_p, prec),
                    close=round(c_p, prec),
                    volume=round(max(vols), 6),
                )
            )
        return bars

    @staticmethod
    def normalize_daily_bars(bars: Iterable[Bar]) -> List[Bar]:
        """Align daily candles cleanly to UTC midnight ``00:00`` ascending."""
        by_day: Dict[int, Bar] = {}
        for bar in bars:
            if bar.close <= 0 or bar.open <= 0:
                continue
            day_ts = (int(bar.time) // 86400) * 86400
            hi = max(bar.high, bar.open, bar.close)
            lo = min(bar.low, bar.open, bar.close) if bar.low > 0 else min(bar.open, bar.close)
            by_day[day_ts] = Bar(
                time=day_ts,
                open=bar.open,
                high=hi,
                low=lo,
                close=bar.close,
                volume=max(float(bar.volume or 0.0), 0.0),
            )
        return [by_day[t] for t in sorted(by_day)]

    @classmethod
    def merge_daily_bars(cls, *layers: Sequence[Bar]) -> List[Bar]:
        """Overlay daily series from lowest-priority archive to live spot tail."""
        merged: Dict[int, Bar] = {}
        for layer in layers:
            for bar in cls.normalize_daily_bars(layer):
                merged[bar.time] = bar
        return [merged[t] for t in sorted(merged)]

    @classmethod
    def fetch_full_daily_history(
        cls,
        symbol: str,
        *,
        coinbase_bars: Optional[Sequence[Bar]] = None,
    ) -> List[Bar]:
        """Stitch the widest available UTC-daily archive from inception to live tail."""
        yahoo_bars = cls.fetch_yahoo_full_daily(symbol)
        bfx_bars = cls.fetch_bitfinex_candles(symbol, "1d", limit=cls.MAX_BITFINEX_LIMIT)

        earliest_known: Optional[int] = None
        for seq in (yahoo_bars, bfx_bars, coinbase_bars or ()):
            if seq:
                ts0 = (int(seq[0].time) // 86400) * 86400
                earliest_known = ts0 if earliest_known is None else min(earliest_known, ts0)

        bitstamp_bars = cls.fetch_bitstamp_daily(symbol, end_ts=earliest_known)
        if bitstamp_bars:
            ts0 = bitstamp_bars[0].time
            earliest_known = ts0 if earliest_known is None else min(earliest_known, ts0)

        coincodex_bars = cls.fetch_coincodex_daily(symbol, end_ts=earliest_known)

        return cls.merge_daily_bars(
            coincodex_bars,
            bitstamp_bars,
            bfx_bars,
            yahoo_bars,
            coinbase_bars or (),
        )

    @staticmethod
    def aggregate_utc_bars(daily_bars: Sequence[Bar], timeframe: str) -> List[Bar]:
        """Aggregate UTC-daily candles into weekly (Monday 00:00 UTC) or monthly bars."""
        tf = timeframe.lower()
        if tf == "1d":
            return list(daily_bars)
        if tf not in ("1wk", "1mo") or not daily_bars:
            return []

        buckets: Dict[int, Bar] = {}
        for bar in daily_bars:
            dt = datetime.fromtimestamp(bar.time, tz=timezone.utc)
            if tf == "1wk":
                monday = dt - timedelta(days=dt.weekday())
                bucket_ts = int(datetime(monday.year, monday.month, monday.day, tzinfo=timezone.utc).timestamp())
            else:
                bucket_ts = int(datetime(dt.year, dt.month, 1, tzinfo=timezone.utc).timestamp())

            prev = buckets.get(bucket_ts)
            if prev is None:
                buckets[bucket_ts] = Bar(
                    time=bucket_ts,
                    open=bar.open,
                    high=bar.high,
                    low=bar.low,
                    close=bar.close,
                    volume=bar.volume,
                )
            else:
                prec = YahooFinanceAdapter._bar_decimals(bar.close)
                buckets[bucket_ts] = Bar(
                    time=bucket_ts,
                    open=prev.open,
                    high=round(max(prev.high, bar.high), prec),
                    low=round(min(prev.low, bar.low), prec),
                    close=bar.close,
                    volume=round(prev.volume + bar.volume, 6),
                )
        return [buckets[t] for t in sorted(buckets)]
