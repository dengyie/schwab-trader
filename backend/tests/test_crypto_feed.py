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

