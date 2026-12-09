"""Tests for global broad-market indices endpoint & caching."""
from __future__ import annotations

from fastapi.testclient import TestClient

from app.core.config import settings
from app.engine.market_indices import GLOBAL_INDICES, clear_indices_cache, get_global_indices
from app.main import app
from app.models.trading import Bar

settings.admin_token = "test-token"
AUTH = {"X-Auth-Token": "test-token"}


def test_indices_hermetic_when_intl_disabled(monkeypatch):
    clear_indices_cache()
    monkeypatch.setattr(settings, "intl_market_data_enabled", False)

    def boom(*_args, **_kwargs):
        raise AssertionError("network must not be touched when INTL_MARKET_DATA=0")

    monkeypatch.setattr("app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_meta", boom)
    monkeypatch.setattr("app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_bars", boom)
    monkeypatch.setattr("app.engine.market_indices._fetch_crypto_macro_raw", boom)

    res = get_global_indices()
    assert set(res["clocks"].keys()) == {"US", "HK", "JP", "CN", "CRYPTO"}
    assert len(res["indices"]) == len(GLOBAL_INDICES)
    assert {item["market"] for item in res["indices"]} == {"US", "HK", "JP", "CN", "CRYPTO"}
    assert res["crypto_macro"] is None


def test_indices_fetch_cache_and_etag(monkeypatch):
    clear_indices_cache()
    monkeypatch.setattr(settings, "intl_market_data_enabled", True)

    calls = {"meta": 0, "bars": 0}

    def fake_meta(symbol: str):
        calls["meta"] += 1
        return {
            "regularMarketPrice": 5000.0,
            "chartPreviousClose": 4950.0,
            "regularMarketDayHigh": 5010.0,
            "regularMarketDayLow": 4940.0,
            "regularMarketTime": 1760000000,
        }

    def fake_bars(symbol: str, timeframe: str = "1h"):
        calls["bars"] += 1
        return [
            Bar(time=1760000000 + i * 3600, open=4900 + i, high=4905 + i, low=4895 + i, close=4900 + i, volume=100)
            for i in range(30)
        ]

    monkeypatch.setattr("app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_meta", fake_meta)
    monkeypatch.setattr("app.adapters.yahoo_adapter.YahooFinanceAdapter.fetch_bars", fake_bars)
    monkeypatch.setattr(
        "app.engine.market_indices._fetch_crypto_macro_raw",
        lambda: {
            "total_market_cap_usd": 3_100_000_000_000.0,
            "total_volume_24h_usd": 120_000_000_000.0,
            "btc_dominance": 56.4,
            "eth_dominance": 12.8,
            "market_cap_change_24h_pct": 2.35,
            "fear_greed_value": 64,
            "fear_greed_label": "Greed",
        },
    )

    client = TestClient(app)
    r1 = client.get("/api/market/indices", headers=AUTH)
    assert r1.status_code == 200
    body = r1.json()
    assert len(body["indices"]) == len(GLOBAL_INDICES)
    sp = next(i for i in body["indices"] if i["symbol"] == "^GSPC")
    assert sp["price"] == 5000.0
    assert sp["change"] == 50.0
    assert sp["change_pct"] == 1.01
    assert len(sp["sparkline"]) == 24
    assert body["crypto_macro"]["btc_dominance"] == 56.4
    assert body["crypto_macro"]["fear_greed_value"] == 64
    assert calls["meta"] == len(GLOBAL_INDICES)
    assert calls["bars"] == len(GLOBAL_INDICES)

    etag = r1.headers.get("etag")
    assert etag
    r2 = client.get("/api/market/indices", headers={**AUTH, "If-None-Match": etag})
    assert r2.status_code == 304
    # Second request inside TTL hits cache with zero extra upstream calls.
    assert calls["meta"] == len(GLOBAL_INDICES)
    assert calls["bars"] == len(GLOBAL_INDICES)


def test_indices_requires_auth():
    client = TestClient(app)
    r = client.get("/api/market/indices")
    assert r.status_code == 401


def test_fractional_crypto_roundtrip():
    from app.engine.matching_engine import VirtualMatchingEngine
    from app.engine.portfolio_ledger import PortfolioLedger
    from app.models.trading import OrderSide, OrderType, Quote

    ledger = PortfolioLedger(initial_capital=10000.0)
    engine = VirtualMatchingEngine(ledger=ledger)
    engine.on_quote(Quote(symbol="BTC-USD", bid=0, ask=0, last=50000.0, market="CRYPTO", currency="USD"))
    buy = engine.submit_order("BTC-USD", OrderSide.BUY, OrderType.MARKET, 0.05)
    assert buy.filled_quantity == 0.05
    pos = ledger.get_position("BTC-USD")
    assert pos is not None and pos.quantity == 0.05 and pos.market == "CRYPTO"
    sell = engine.submit_order("BTC-USD", OrderSide.SELL, OrderType.MARKET, 0.05)
    assert sell.filled_quantity == 0.05
    pos_after = ledger.get_position("BTC-USD")
    assert pos_after is not None and pos_after.quantity == 0.0


def test_crypto_leaders_failure_applies_cooldown(monkeypatch):
    from app.core.config import settings
    from app.engine.market_indices import clear_indices_cache, get_crypto_leaders

    clear_indices_cache()
    monkeypatch.setattr(settings, "intl_market_data_enabled", True)
    calls = {"n": 0}

    def failing_fetch():
        calls["n"] += 1
        return None

    monkeypatch.setattr("app.engine.market_indices._fetch_crypto_leaders_raw", failing_fetch)
    monkeypatch.setattr("app.engine.market_indices._fetch_crypto_macro_raw", lambda: None)

    get_crypto_leaders()
    get_crypto_leaders()
    assert calls["n"] == 1

