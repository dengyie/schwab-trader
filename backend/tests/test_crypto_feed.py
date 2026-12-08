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
