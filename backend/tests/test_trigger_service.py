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
