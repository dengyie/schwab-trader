"""Unit & API tests for CryptoFeedService, L2 depth, recent trades, and leaders."""
from __future__ import annotations

from fastapi.testclient import TestClient

from app.core.config import settings
from app.engine.crypto_feed import CryptoFeedService
from app.engine.market_indices import clear_indices_cache, get_crypto_leaders
from app.engine.multi_market_feed import MultiMarketFeed
from app.main import app

settings.admin_token = "test-token"
AUTH = {"X-Auth-Token": "test-token"}


class _FakeResp:
    def __init__(self, status_code: int, payload):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class _FakeClient:
    def __init__(self, routes: dict):
        self.routes = routes
        self.calls = []

    def get(self, url: str, params=None):
        self.calls.append((url, params))
        for suffix, resp in self.routes.items():
            if url.endswith(suffix):
                return resp
        return _FakeResp(404, {"message": "NotFound"})

    def close(self):
        pass


def test_crypto_feed_hermetic_when_disabled():
    feed = CryptoFeedService(symbols=["BTC-USD"], enabled=False)

    def boom(*_args, **_kwargs):
        raise AssertionError("network must not be touched when disabled")

    feed._get_client = boom  # type: ignore[method-assign]
    assert feed.get_latest_quote("BTC-USD") is None
    assert feed.get_order_book("BTC-USD") is None
    assert feed.get_recent_trades("BTC-USD") == []


def test_crypto_feed_coinbase_l2_quote_and_deduped_trades():
    feed = CryptoFeedService(symbols=["BTC-USD"], enabled=True)
    fake_client = _FakeClient({
        "/products/BTC-USD/stats": _FakeResp(200, {
            "open": "46000.00",
            "high": "48000.00",
            "low": "45500.00",
            "last": "47000.00",
            "volume": "18200.5",
        }),
        "/products/BTC-USD/ticker": _FakeResp(200, {
            "price": "47010.00",
            "bid": "47009.50",
            "ask": "47010.50",
            "size": "0.025",
            "volume": "18200.5",
            "time": "2026-12-08T18:00:00Z",
        }),
        "/products/BTC-USD/book": _FakeResp(200, {
            "bids": [["47009.50", "0.42"], ["47008.00", "1.15"]],
            "asks": [["47010.50", "0.31"], ["47012.00", "0.90"]],
        }),
        "/products/BTC-USD/trades": _FakeResp(200, [
            {"trade_id": 1002, "side": "sell", "size": "0.015", "price": "47010.00", "time": "2026-12-08T18:00:00Z"},
            {"trade_id": 1001, "side": "buy", "size": "0.100", "price": "47009.50", "time": "2026-12-08T17:59:58Z"},
        ]),
    })
    feed._get_client = lambda: fake_client  # type: ignore[method-assign]

    bars_emitted = []
    feed.subscribe_bar(lambda sym, bar: bars_emitted.append((sym, bar)))

    quote, depth, new_trades = feed._fetch_and_store("BTC-USD", include_depth=True, include_trades=True)
    assert quote is not None
    assert quote.symbol == "BTC-USD"
    assert quote.market == "CRYPTO"
    assert quote.book_available is True
    assert quote.bid == 47009.50 and quote.bid_size == 0.42
    assert quote.ask == 47010.50 and quote.ask_size == 0.31
    assert quote.prev_close == 46000.00
    assert depth is not None and len(depth["bids"]) == 2 and len(depth["asks"]) == 2
    assert len(new_trades) == 2
    assert new_trades[0].trade_id == "1001" and new_trades[0].side.value == "SELL"
    assert new_trades[1].trade_id == "1002" and new_trades[1].side.value == "BUY"
    assert len(bars_emitted) == 1 and bars_emitted[0][1].close == 47010.00

    # Second poll with same trade_ids produces zero duplicate new trades.
    _, _, new_trades_2 = feed._fetch_and_store("BTC-USD", include_depth=True, include_trades=True)
    assert new_trades_2 == []


def test_crypto_feed_falls_back_to_yahoo_on_404(monkeypatch):
    feed = CryptoFeedService(symbols=["TON-USD"], enabled=True)
    feed._get_client = lambda: _FakeClient({})  # type: ignore[method-assign]
    monkeypatch.setattr(
        "app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_meta",
        lambda sym: {"regularMarketPrice": 5.42, "previousClose": 5.10, "regularMarketTime": 1760000000},
    )
    q, depth, trades = feed._fetch_and_store("TON-USD", include_depth=True, include_trades=True)
    assert q is not None and q.last == 5.42 and q.source == "yahoo" and q.book_available is False
    assert depth is None and trades == []


def test_multi_market_feed_routes_crypto_separately():
    class _StubFeed:
        def __init__(self, name):
            self.name = name
            self.symbols = []
            self.latest_quotes = {}
            self.last_trade_prices = {}
            self.historical_bars = {}

        def get_latest_quote(self, sym):
            return self.name

        def get_order_book(self, sym):
            return {"symbol": sym, "bids": [["10", "0.5"]], "asks": [["11", "0.5"]]}

        def get_recent_trades(self, sym):
            return []

    us, intl, crypto = _StubFeed("us"), _StubFeed("intl"), _StubFeed("crypto")
    mm = MultiMarketFeed(us, intl, crypto_feed=crypto)
    assert mm.get_latest_quote("SPY") == "us"
    assert mm.get_latest_quote("0700.HK") == "intl"
    assert mm.get_latest_quote("BTC-USD") == "crypto"
    assert mm.get_order_book("BTC-USD")["bids"] == [["10", "0.5"]]


def test_crypto_leaders_and_endpoints_hermetic_when_disabled(monkeypatch):
    clear_indices_cache()
    monkeypatch.setattr(settings, "intl_market_data_enabled", False)

    def boom(*_args, **_kwargs):
        raise AssertionError("network must not be touched")

    monkeypatch.setattr("app.engine.market_indices._fetch_crypto_leaders_raw", boom)
    monkeypatch.setattr("app.engine.market_indices._fetch_crypto_macro_raw", boom)

    res = get_crypto_leaders()
    assert res["leaders"] == []

    client = TestClient(app)
    r_leaders = client.get("/api/market/crypto/leaders", headers=AUTH)
    assert r_leaders.status_code == 200
    assert r_leaders.json()["leaders"] == []

    r_depth = client.get("/api/market/depth?symbol=BTC-USD", headers=AUTH)
    assert r_depth.status_code == 200
    assert r_depth.json()["symbol"] == "BTC-USD"

    r_trades = client.get("/api/market/trades?symbol=BTC-USD", headers=AUTH)
    assert r_trades.status_code == 200
    assert isinstance(r_trades.json(), list)


def test_coinbase_product_maps_stable_quotes():
    assert CryptoFeedService._coinbase_product("BTC-USD") == "BTC-USD"
    assert CryptoFeedService._coinbase_product("ETH-USDT") == "ETH-USD"
    assert CryptoFeedService._coinbase_product("SOL-USDC") == "SOL-USD"


def test_multi_market_decorate_quote_preserves_crypto_book():
    from datetime import datetime, timezone
    from app.models.trading import Quote

    class _WipingUsFeed:
        def decorate_quote(self, _q):
            raise AssertionError("US decorator must not run on CRYPTO quotes")

    mm = MultiMarketFeed(_WipingUsFeed(), _WipingUsFeed())
    q = Quote(
        symbol="DOGE-USD",
        bid=0.35,
        ask=0.36,
        bid_size=1200.0,
        ask_size=900.0,
        last=0.355,
        timestamp=datetime.now(timezone.utc),
        market="CRYPTO",
        currency="USD",
        book_available=True,
        source="coinbase",
    )
    out = mm.decorate_quote(q)
    assert out is q and out.book_available is True and out.bid == 0.35


def test_crypto_quote_fetch_does_not_freeze_order_book():
    feed = CryptoFeedService(symbols=["BTC-USD"], enabled=True)
    fake_client = _FakeClient({
        "/products/BTC-USD/stats": _FakeResp(200, {
            "open": "46000", "high": "48000", "low": "45000", "last": "47000", "volume": "100",
        }),
        "/products/BTC-USD/ticker": _FakeResp(200, {
            "price": "47010", "bid": "47009", "ask": "47011", "size": "0.1", "volume": "100", "time": "2026-12-08T18:00:00Z",
        }),
        "/products/BTC-USD/book": _FakeResp(200, {
            "bids": [["47009", "0.5"]], "asks": [["47011", "0.4"]],
        }),
    })
    feed._get_client = lambda: fake_client  # type: ignore[method-assign]

    # Quote-only fetch must NOT populate _book_fetched_at or overwrite L2 book cache.
    q = feed.get_latest_quote("BTC-USD")
    assert q is not None and q.last == 47010.0
    book = feed.get_order_book("BTC-USD")
    assert book is not None and book["bids"] == [["47009", "0.5"]]


def test_ensure_daily_stats_accepts_more_than_8_symbols_and_caches_404():
    syms = [f"COIN{i}-USD" for i in range(10)]
    feed = CryptoFeedService(symbols=syms, enabled=True)
    calls = []

    class _MultiStatsClient:
        def get(self, url, params=None):
            calls.append(url)
            if "COIN9-USD" in url:
                return _FakeResp(404, {})
            return _FakeResp(200, {"open": "10", "high": "12", "low": "9", "last": "11", "volume": "50"})

        def close(self):
            pass

    feed._get_client = lambda: _MultiStatsClient()  # type: ignore[method-assign]
    feed.ensure_daily_stats(syms)
    assert len(calls) == 10
    assert feed.get_daily_stats("COIN8-USD")["day_high"] == 12.0
    assert feed._is_coinbase_unsupported("COIN9-USD") is True


def test_crypto_feed_native_coinbase_candles_and_yahoo_fallback(monkeypatch):
    from app.models.trading import Bar

    feed = CryptoFeedService(symbols=["BTC-USD", "TON-USD"], enabled=True)
    # Coinbase /candles format: [time, low, high, open, close, volume] (newest-first)
    candles_client = _FakeClient({
        "/products/BTC-USD/candles": _FakeResp(200, [
            [1760004000, 91000.0, 92000.0, 91500.0, 91800.0, 12.5],
            [1760000400, 90000.0, 91600.0, 90100.0, 91500.0, 9.2],
        ]),
    })
    feed._get_client = lambda: candles_client  # type: ignore[method-assign]

    yahoo_called = []
    monkeypatch.setattr(
        "app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_bars",
        lambda sym, timeframe="15m", tz=None, period1=None, period2=None: (
            yahoo_called.append((sym, timeframe)) or [Bar(time=1760000000, open=5.0, high=5.5, low=4.9, close=5.2, volume=100.0)]
        ),
    )

    btc_bars = feed.get_bars("BTC-USD", timeframe="1h")
    assert len(btc_bars) == 2
    assert btc_bars[0].time < btc_bars[1].time
    assert btc_bars[1].close == 91800.0
    assert yahoo_called == []

    # Unsupported pair on Coinbase falls back cleanly to Yahoo Finance candles.
    ton_bars = feed.get_bars("TON-USD", timeframe="1h")
    assert len(ton_bars) == 1 and ton_bars[0].close == 5.2
    assert yahoo_called == [("TON-USD", "1h")]
    assert feed._is_coinbase_unsupported("TON-USD") is True


def test_crypto_history_adapter_merge_aggregate_and_bitfinex_backoff():
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
    from app.models.trading import Bar

    # Layer ordering: CoinCodex < Bitstamp < Bitfinex < Yahoo < Coinbase
    d_early = int(__import__("datetime").datetime(2010, 7, 17, 12, 0, tzinfo=__import__("datetime").timezone.utc).timestamp())
    d_bs = int(__import__("datetime").datetime(2011, 8, 18, 0, 0, tzinfo=__import__("datetime").timezone.utc).timestamp())
    d_mon = int(__import__("datetime").datetime(2026, 12, 14, 0, 0, tzinfo=__import__("datetime").timezone.utc).timestamp())
    d_tue = int(__import__("datetime").datetime(2026, 12, 15, 0, 0, tzinfo=__import__("datetime").timezone.utc).timestamp())

    merged = CryptoHistoryAdapter.merge_daily_bars(
        [Bar(time=d_early, open=0.05, high=0.05, low=0.05, close=0.05, volume=10.0),
         Bar(time=d_bs, open=9.0, high=9.0, low=9.0, close=9.0, volume=1.0)],
        [Bar(time=d_bs, open=10.9, high=11.5, low=10.8, close=10.9, volume=100.0)],
        [Bar(time=d_mon, open=90000.0, high=91000.0, low=89500.0, close=90500.0, volume=500.0)],
        [Bar(time=d_mon, open=90100.0, high=91200.0, low=89900.0, close=90800.0, volume=800.0),
         Bar(time=d_tue, open=90800.0, high=92000.0, low=90700.0, close=91500.0, volume=900.0)],
    )
    assert [b.time for b in merged] == [
        (d_early // 86400) * 86400,
        d_bs,
        d_mon,
        d_tue,
    ]
    # Higher-priority exchange layers must win over CoinCodex / older feeds on overlap.
    assert merged[1].close == 10.9
    assert merged[2].close == 90800.0 and merged[2].volume == 800.0

    weekly = CryptoHistoryAdapter.aggregate_utc_bars(merged, "1wk")
    assert len(weekly) == 3
    assert weekly[-1].time == d_mon  # Monday 00:00 UTC anchor
    assert weekly[-1].open == 90100.0 and weekly[-1].close == 91500.0
    assert weekly[-1].high == 92000.0 and weekly[-1].low == 89900.0

    monthly = CryptoHistoryAdapter.aggregate_utc_bars(merged, "1mo")
    dec_1 = int(__import__("datetime").datetime(2026, 12, 1, 0, 0, tzinfo=__import__("datetime").timezone.utc).timestamp())
    assert monthly[-1].time == dec_1 and monthly[-1].close == 91500.0

    # Bitfinex end_ms queries must send sort=-1 so 5000 bars immediately precede end_ms without gaps.
    captured_params = []

    class _RecordingClient:
        def get(self, url, params=None):
            captured_params.append(dict(params or {}))
            return _FakeResp(200, [[1451606000000, 430.0, 431.0, 432.0, 429.0, 10.0]])

        def close(self):
            pass

    CryptoHistoryAdapter.fetch_bitfinex_candles(
        "BTC-USD", "4h", end_ms=1451606400000, client=_RecordingClient()
    )
    assert captured_params and captured_params[0]["sort"] == -1

    # Bitfinex HTTP 200 ["error", 11010, ...] arms backoff instead of thrashing.
    rl_client = _FakeClient({
        "/candles/trade:1D:tBTCUSD/hist": _FakeResp(200, ["error", 11010, "ratelimit: error"]),
    })
    assert CryptoHistoryAdapter.fetch_bitfinex_candles("BTC-USD", "1d", client=rl_client) == []
    assert CryptoHistoryAdapter._is_bitfinex_cooling() is True


def test_crypto_feed_coarse_archive_reuse_and_v3_disk_migration(tmp_path, monkeypatch):
    from datetime import datetime, timezone
    import json
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
    from app.models.trading import Bar

    # Pre-seed an old v2 truncated 1d cache file (600 bars) on disk; format_version=3 must ignore it.
    bars_dir = tmp_path / "bars"
    bars_dir.mkdir(parents=True, exist_ok=True)
    old_file = bars_dir / "BTC-USD_1d.json"
    old_file.write_text(json.dumps({
        "v": 2,
        "symbol": "BTC-USD",
        "timeframe": "1d",
        "fetched_at": 1700000000.0,
        "bars": [[1700000000, 35000.0, 36000.0, 34000.0, 35500.0, 100.0]],
    }), encoding="utf-8")

    day_2010 = int(datetime(2010, 7, 17, 0, 0, tzinfo=timezone.utc).timestamp())
    day_2026a = int(datetime(2026, 12, 14, 0, 0, tzinfo=timezone.utc).timestamp())
    day_2026b = int(datetime(2026, 12, 15, 0, 0, tzinfo=timezone.utc).timestamp())

    archive_calls = []
    monkeypatch.setattr(
        CryptoHistoryAdapter,
        "fetch_full_daily_history",
        classmethod(lambda cls, sym, coinbase_bars=None: (
            archive_calls.append(sym) or [
                Bar(time=day_2010, open=0.05, high=0.06, low=0.05, close=0.05, volume=100.0),
                Bar(time=day_2026a, open=90000.0, high=91000.0, low=89500.0, close=90500.0, volume=1000.0),
            ]
        )),
    )

    feed = CryptoFeedService(symbols=["BTC-USD"], enabled=True, cache_dir=str(tmp_path))
    feed._get_client = lambda: _FakeClient({
        "/products/BTC-USD/candles": _FakeResp(200, [
            [day_2026b, 90400.0, 92000.0, 90500.0, 91200.0, 420.0],
        ]),
    })  # type: ignore[method-assign]

    daily = feed.get_bars("BTC-USD", timeframe="1d")
    assert len(archive_calls) == 1
    assert daily[0].time == day_2010
    assert (bars_dir / "BTC-USD_1d.oldformat").exists()

    # Subsequent 1wk / 1mo fetches derive from fresh 1d archive with zero duplicate archive calls.
    weekly = feed.get_bars("BTC-USD", timeframe="1wk")
    monthly = feed.get_bars("BTC-USD", timeframe="1mo")
    assert len(archive_calls) == 1
    assert weekly[0].time <= day_2010
    assert monthly[0].time == int(datetime(2010, 7, 1, 0, 0, tzinfo=timezone.utc).timestamp())

    # Simulate 1d TTL expiry while 1d_archive remains fresh: only incremental tail updates, no full archive crawl.
    feed._bar_cache.fetched_at["BTC-USD"]["1d"] = 1.0
    refreshed = feed._fetch_coarse_bars("BTC-USD", "1d")
    assert len(archive_calls) == 1
    assert refreshed is not None and refreshed[-1].time == day_2026b and refreshed[-1].close == 91200.0


def test_crypto_feed_4h_bitfinex_chunk_segment_bridge(monkeypatch):
    import time
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
    from app.models.trading import Bar

    feed = CryptoFeedService(symbols=["BTC-USD"], enabled=True)
    feed._get_client = lambda: _FakeClient({})  # type: ignore[method-assign]
    monkeypatch.setattr(
        "app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_bars",
        lambda *_args, **_kwargs: [],
    )

    now = int(time.time())
    old_cursor = now - 400 * 86400
    base_t = old_cursor - 700 * 14400
    chunk = [
        Bar(time=base_t + i * 14400, open=50000.0, high=50100.0, low=49900.0, close=50050.0, volume=10.0)
        for i in range(700)
    ]

    bfx_calls = []
    monkeypatch.setattr(
        CryptoHistoryAdapter,
        "fetch_bitfinex_candles",
        classmethod(lambda cls, sym, tf, start_ms=None, end_ms=None, limit=5000, client=None: (
            bfx_calls.append((sym, tf, limit)) or chunk
        )),
    )

    page1, _, has_more1 = feed.get_historical_segment("BTC-USD", "4h", old_cursor)
    assert len(page1) == 300 and has_more1 is True and page1[-1].time < old_cursor

    # Next page strictly inside the same Bitfinex 5000-bar window must slice RAM without extra HTTP.
    page2, _, has_more2 = feed.get_historical_segment("BTC-USD", "4h", page1[0].time)
    assert len(page2) == 300 and has_more2 is True and page2[-1].time < page1[0].time
    assert len(bfx_calls) == 1


def test_crypto_history_adapter_coincodex_and_bitstamp_backward_walk():
    from datetime import datetime, timezone
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter

    # 1. CoinCodex collapses multiple sub-daily points on the same UTC day into OHLC
    #    and terminates cleanly as soon as an older slice returns empty [].
    d_day = int(datetime(2010, 7, 17, 0, 0, tzinfo=timezone.utc).timestamp())
    calls = []

    class _CoincodexClient:
        def get(self, url, params=None):
            calls.append(url)
            if "/2009-07-18/" in url or "/2008-" in url or "2010-07-17/2010-07-17" in url:
                return _FakeResp(200, {"BTC": []})
            if len(calls) == 1:
                return _FakeResp(200, {
                    "BTC": [
                        [d_day + 3600, 0.05, 120.0],
                        [d_day + 7200, 0.08, 300.0],
                        [d_day + 10800, 0.04, 250.0],
                        [d_day + 14400, 0.07, 180.0],
                    ]
                })
            return _FakeResp(200, {"BTC": []})

        def close(self):
            pass

    cc_bars = CryptoHistoryAdapter.fetch_coincodex_daily(
        "BTC-USD", end_ts=d_day + 10 * 86400, floor_ts=d_day - 365 * 86400, client=_CoincodexClient()
    )
    assert len(cc_bars) == 1
    assert cc_bars[0].time == d_day
    assert (cc_bars[0].open, cc_bars[0].high, cc_bars[0].low, cc_bars[0].close) == (0.05, 0.08, 0.04, 0.07)
    assert cc_bars[0].volume == 300.0
    assert len(calls) == 2

    # 2. Bitstamp backward paging fetches 2017 XRP-USD OHLCV instead of getting stuck at 2011.
    end_xrp = int(datetime(2017, 5, 19, 0, 0, tzinfo=timezone.utc).timestamp())
    bs_params = []

    class _BitstampClient:
        def get(self, url, params=None):
            bs_params.append((url, dict(params or {})))
            if "xrpusd" in url and (params or {}).get("end") == end_xrp:
                return _FakeResp(200, {
                    "data": {
                        "ohlc": [
                            {"timestamp": str(end_xrp - 86400), "open": "0.20", "high": "0.25", "low": "0.18", "close": "0.23", "volume": "500"},
                            {"timestamp": str(end_xrp), "open": "0.23", "high": "0.30", "low": "0.22", "close": "0.28", "volume": "750"},
                        ]
                    }
                })
            return _FakeResp(200, {"data": {"ohlc": []}})

        def close(self):
            pass

    bs_bars = CryptoHistoryAdapter.fetch_bitstamp_daily("XRP-USD", end_ts=end_xrp, client=_BitstampClient())
    assert len(bs_bars) == 2 and bs_bars[0].time == end_xrp - 86400
    assert bs_params[0][1]["end"] == end_xrp
    assert bs_params[0][1]["start"] == end_xrp - 999 * 86400


def test_crypto_feed_4h_partial_bitfinex_bridges_to_coinbase(monkeypatch):
    import time
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
    from app.models.trading import Bar

    feed = CryptoFeedService(symbols=["DOGE-USD"], enabled=True)
    now = int(time.time())
    old_cursor = now - 300 * 86400
    # Simulate Bitfinex listing only having 50 bars right below old_cursor (< 300 page_size).
    bfx_partial = [
        Bar(time=old_cursor - (50 - i) * 14400, open=0.20, high=0.21, low=0.19, close=0.205, volume=100.0)
        for i in range(50)
    ]
    monkeypatch.setattr(
        CryptoHistoryAdapter,
        "fetch_bitfinex_candles",
        classmethod(lambda cls, sym, tf, start_ms=None, end_ms=None, limit=5000, client=None: bfx_partial),
    )

    # Simulate Coinbase supplying the earlier 250 bars immediately preceding bfx_partial[0].time.
    cb_cursor = bfx_partial[0].time
    cb_older = [
        Bar(time=cb_cursor - (250 - i) * 14400, open=0.10, high=0.12, low=0.09, close=0.11, volume=50.0)
        for i in range(250)
    ]
    monkeypatch.setattr(feed, "_fetch_coinbase_candles", lambda *_args, **_kwargs: cb_older)
    monkeypatch.setattr(
        "app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_bars",
        lambda *_args, **_kwargs: [],
    )

    bars, _, has_more = feed.get_historical_segment("DOGE-USD", "4h", old_cursor)
    assert len(bars) == 300
    assert has_more is True
    assert bars[0].time == cb_older[0].time and bars[-1].time == bfx_partial[-1].time
    assert "archive" in feed.health()


def test_crypto_history_aggregate_preserves_subdollar_precision():
    from datetime import datetime, timezone
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
    from app.models.trading import Bar

    t1 = int(datetime(2011, 2, 7, 0, 0, tzinfo=timezone.utc).timestamp())
    t2 = int(datetime(2011, 2, 8, 0, 0, tzinfo=timezone.utc).timestamp())
    daily = [
        Bar(time=t1, open=0.895123, high=0.95, low=0.812345, close=0.92, volume=10.0),
        Bar(time=t2, open=0.92, high=1.12, low=0.91, close=1.08, volume=20.0),
    ]
    weekly = CryptoHistoryAdapter.aggregate_utc_bars(daily, "1wk")
    assert len(weekly) == 1
    assert weekly[0].low == 0.812345

