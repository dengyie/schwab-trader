"""Tests for server-side persistent price triggers and /api/triggers endpoints."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import create_api_router
from app.core.config import settings
from app.engine.matching_engine import VirtualMatchingEngine
from app.engine.portfolio_ledger import PortfolioLedger
from app.engine.state_store import JsonStateStore
from app.engine.trigger_service import TriggerService
from app.models.trading import OrderSide, OrderStatus, OrderType, Quote

settings.admin_token = "test-token"
AUTH = {"X-Auth-Token": "test-token"}


class _StubFeed:
    symbols = ["BTC-USD", "0700.HK", "SPY"]
    historical_bars: dict = {}

    def __init__(self, quotes=None):
        self._quotes = dict(quotes or {})

    def get_latest_quote(self, sym: str):
        return self._quotes.get(sym.upper())

    def activate(self, sym: str):
        pass


def test_trigger_service_fires_on_crossing_and_cancels_oco_sibling(tmp_path):
    store = JsonStateStore(str(tmp_path), filename="triggers.json")
    ledger = PortfolioLedger(initial_capital=100000.0)
    broker = VirtualMatchingEngine(ledger)
    # Seed a 0.5 BTC position
    broker.on_quote(Quote(symbol="BTC-USD", bid=50000.0, ask=50000.0, last=50000.0, market="CRYPTO", currency="USD"))
    buy_ord = broker.submit_order("BTC-USD", OrderSide.BUY, OrderType.MARKET, 0.5)
    assert buy_ord.status == OrderStatus.FILLED

    feed = _StubFeed({"BTC-USD": Quote(symbol="BTC-USD", bid=50000.0, ask=50000.0, last=50000.0, market="CRYPTO", currency="USD")})
    svc = TriggerService(broker=broker, feed=feed, state_store=store)

    tp = svc.create_trigger(
        trigger_id="trg_tp",
        symbol="BTC-USD",
        trigger_type="takeProfit",
        operator="gte",
        threshold=55000.0,
        side=OrderSide.SELL,
        order_type=OrderType.MARKET,
        quantity_mode="percent",
        quantity_value=100.0,
        linked_trigger_id="trg_sl",
    )
    sl = svc.create_trigger(
        trigger_id="trg_sl",
        symbol="BTC-USD",
        trigger_type="stopLoss",
        operator="lte",
        threshold=47000.0,
        side=OrderSide.SELL,
        order_type=OrderType.MARKET,
        quantity_mode="percent",
        quantity_value=100.0,
        linked_trigger_id="trg_tp",
    )
    assert tp.status == "armed" and sl.status == "armed"

    # Below threshold: nothing triggers
    assert svc.on_quote(Quote(symbol="BTC-USD", bid=52000.0, ask=52010.0, last=52000.0, market="CRYPTO", currency="USD")) == []

    # Cross take-profit >= 55000 -> executes sell 0.5 BTC and cancels SL sibling
    q_hit = Quote(symbol="BTC-USD", bid=55100.0, ask=55120.0, last=55100.0, market="CRYPTO", currency="USD")
    broker.on_quote(q_hit)
    fired = svc.on_quote(q_hit)
    assert len(fired) == 1
    assert fired[0].id == "trg_tp"
    assert fired[0].status == "completed"
    assert fired[0].triggered_order_id is not None

    sl_after = svc.get_trigger("trg_sl")
    assert sl_after is not None and sl_after.status == "cancelled"
    assert broker.get_position("BTC-USD") is None or broker.get_position("BTC-USD").quantity == 0

    # Survives restart via persisted JSON store
    reloaded = TriggerService(broker=broker, feed=feed, state_store=store)
    assert reloaded.get_trigger("trg_tp").status == "completed"
    assert reloaded.get_trigger("trg_sl").status == "cancelled"


def test_trigger_service_defers_closed_equity_market_order_without_burning(monkeypatch):
    ledger = PortfolioLedger(initial_capital=100000.0)
    broker = VirtualMatchingEngine(ledger)
    broker.on_quote(Quote(symbol="0700.HK", bid=400.0, ask=400.0, last=400.0, market="HK", currency="HKD"))
    feed = _StubFeed({"0700.HK": Quote(symbol="0700.HK", bid=400.0, ask=400.0, last=400.0, market="HK", currency="HKD")})
    svc = TriggerService(broker=broker, feed=feed)

    monkeypatch.setattr("app.engine.trigger_service.is_market_open", lambda _m: False)
    trg = svc.create_trigger(
        symbol="0700.HK",
        operator="gte",
        threshold=410.0,
        side=OrderSide.BUY,
        order_type=OrderType.MARKET,
        quantity_mode="fixed",
        quantity_value=100.0,
    )
    fired_closed = svc.on_quote(Quote(symbol="0700.HK", bid=415.0, ask=416.0, last=415.0, market="HK", currency="HKD"))
    assert fired_closed == []
    still_armed = svc.get_trigger(trg.id)
    assert still_armed is not None and still_armed.status == "armed"


def test_trigger_rest_endpoints_crud_and_auth():
    ledger = PortfolioLedger(initial_capital=100000.0)
    broker = VirtualMatchingEngine(ledger)
    feed = _StubFeed()
    svc = TriggerService(broker=broker, feed=feed)
    app2 = FastAPI()
    app2.include_router(create_api_router(broker, feed, trigger_service=svc))
    client = TestClient(app2)

    assert client.get("/api/triggers").status_code == 401

    resp = client.post(
        "/api/triggers",
        json={
            "id": "ui-trg-1",
            "symbol": "BTC-USD",
            "trigger_type": "takeProfit",
            "operator": "gte",
            "threshold": 99000.0,
            "side": "SELL",
            "order_type": "LIMIT",
            "limit_price": 98900.0,
            "quantity_mode": "fixed",
            "quantity_value": 0.05,
        },
        headers=AUTH,
    )
    assert resp.status_code == 200
    assert resp.json()["id"] == "ui-trg-1"
    assert len(client.get("/api/triggers", headers=AUTH).json()) == 1

    paused = client.patch("/api/triggers/ui-trg-1", json={"status": "paused"}, headers=AUTH)
    assert paused.status_code == 200 and paused.json()["status"] == "paused"

    deleted = client.delete("/api/triggers/ui-trg-1", headers=AUTH)
    assert deleted.status_code == 200
    assert client.get("/api/triggers", headers=AUTH).json() == []


def test_percent_buy_trigger_respects_allow_margin_false(monkeypatch):
    from app.models.trading import Portfolio

    monkeypatch.setattr("app.engine.trigger_service.is_market_open", lambda _m: True)

    class _MarginBroker:
        def __init__(self):
            self.submitted = []

        def get_portfolio(self):
            return Portfolio(cash=10_000.0, buying_power=40_000.0, total_equity=10_000.0, fx_rates={"USD": 1.0})

        def get_position(self, sym):
            return None

        def submit_order(self, **kwargs):
            from app.models.trading import Order

            self.submitted.append(kwargs)
            return Order(
                order_id="ord_pct_1",
                symbol=kwargs["symbol"],
                side=kwargs["side"],
                order_type=kwargs["order_type"],
                quantity=kwargs["quantity"],
                status=OrderStatus.FILLED,
            )

    broker = _MarginBroker()
    feed = _StubFeed({"SPY": Quote(symbol="SPY", bid=98.0, ask=99.5, last=99.0, market="US", currency="USD")})
    svc = TriggerService(broker=broker, feed=feed)
    svc.create_trigger(
        trigger_id="trg_no_margin",
        symbol="SPY",
        operator="gte",
        threshold=100.0,
        side=OrderSide.BUY,
        order_type=OrderType.LIMIT,
        limit_price=100.0,
        quantity_mode="percent",
        quantity_value=50.0,
        source="ai",
        allow_margin=False,
    )
    fired = svc.on_quote(Quote(symbol="SPY", bid=101.0, ask=102.0, last=101.0, market="US", currency="USD"))
    assert len(fired) == 1 and fired[0].status == "completed"
    # 50% of $10,000 cash = $5,000 -> 50 shares at $100 (NOT 200 shares from $40,000 buying_power)
    assert broker.submitted[0]["quantity"] == pytest.approx(50.0)


def test_trigger_rejected_order_marks_failed_and_preserves_oco_sibling(monkeypatch):
    from app.models.trading import Order

    monkeypatch.setattr("app.engine.trigger_service.is_market_open", lambda _m: True)

    class _RejectingBroker:
        def get_portfolio(self):
            from app.models.trading import Portfolio

            return Portfolio(cash=100.0, buying_power=100.0, total_equity=100.0, fx_rates={"USD": 1.0})

        def get_position(self, sym):
            return None

        def submit_order(self, **kwargs):
            return Order(
                order_id="ord_rej_1",
                symbol=kwargs["symbol"],
                side=kwargs["side"],
                order_type=kwargs["order_type"],
                quantity=kwargs["quantity"],
                status=OrderStatus.REJECTED,
                reject_reason="Insufficient buying power",
            )

    feed = _StubFeed({"SPY": Quote(symbol="SPY", bid=100.0, ask=100.0, last=100.0)})
    svc = TriggerService(broker=_RejectingBroker(), feed=feed)
    listener_calls = []
    svc.register_fire_listener(lambda trg, ord_obj: listener_calls.append((trg.status, ord_obj)))

    svc.create_trigger(
        trigger_id="trg_primary",
        symbol="SPY",
        operator="gte",
        threshold=105.0,
        side=OrderSide.BUY,
        order_type=OrderType.MARKET,
        quantity_mode="fixed",
        quantity_value=10.0,
        linked_trigger_id="trg_sibling",
    )
    svc.create_trigger(
        trigger_id="trg_sibling",
        symbol="SPY",
        operator="lte",
        threshold=90.0,
        side=OrderSide.SELL,
        order_type=OrderType.MARKET,
        quantity_mode="fixed",
        quantity_value=10.0,
        linked_trigger_id="trg_primary",
    )
    fired = svc.on_quote(Quote(symbol="SPY", bid=106.0, ask=106.0, last=106.0))
    assert len(fired) == 1
    assert fired[0].status == "failed"
    assert "Insufficient buying power" in (fired[0].status_reason or "")
    assert svc.get_trigger("trg_sibling").status == "armed"
    assert listener_calls == [("failed", None)]


def test_trigger_create_request_rejects_invalid_enum_strings():
    ledger = PortfolioLedger(initial_capital=100000.0)
    broker = VirtualMatchingEngine(ledger)
    feed = _StubFeed()
    svc = TriggerService(broker=broker, feed=feed)
    app2 = FastAPI()
    app2.include_router(create_api_router(broker, feed, trigger_service=svc))
    client = TestClient(app2)

    for bad_field, bad_val in (("operator", "approx"), ("price_source", "vwap"), ("quantity_mode", "lots")):
        payload = {
            "symbol": "SPY",
            "operator": "gte",
            "threshold": 500.0,
            "side": "BUY",
            "order_type": "MARKET",
            "quantity_mode": "fixed",
            "quantity_value": 1,
        }
        payload[bad_field] = bad_val
        assert client.post("/api/triggers", json=payload, headers=AUTH).status_code == 422

    # Mixed-case valid strings still normalize and succeed
    ok = client.post(
        "/api/triggers",
        json={
            "symbol": "SPY",
            "operator": "GTE",
            "price_source": "MID",
            "threshold": 500.0,
            "side": "buy",
            "order_type": "MARKET",
            "quantity_mode": "FIXED",
            "quantity_value": 1,
        },
        headers=AUTH,
    )
    assert ok.status_code == 200
    assert ok.json()["operator"] == "gte"
    assert ok.json()["price_source"] == "mid"
