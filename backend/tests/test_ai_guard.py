"""Tests for 7-layer AI Risk Guard, FX normalization, HITL workflow, Kill Switch,
3-state Circuit Breaker, Trigger fire-time guard, ownership isolation, and WS gating."""
from __future__ import annotations

import os
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

os.environ["BROKER_PROVIDER"] = "virtual"
os.environ["MARKET_DATA_PROVIDER"] = "simulation"
os.environ["FX_ENABLED"] = "0"
os.environ["INTL_MARKET_DATA"] = "0"

from app.core import auth as _auth
from app.core.ai_auth import AiKeyStore
from app.core.config import settings
from app.engine.ai_audit import AiAuditStore
from app.engine.ai_guard import AiRiskGuard
from app.main import (
    ai_audit_store,
    ai_guard,
    ai_key_store,
    app,
    feed,
    ledger,
    trigger_service,
    virtual_engine,
)
from app.models.ai import (
    AiGlobalPolicyPatchRequest,
    AiKeyCreateRequest,
    AiKeyPolicy,
    AuthPrincipal,
    CircuitResetRequest,
    KillSwitchRequest,
)
from app.models.trading import OrderSide, OrderType, Portfolio, Position, Quote, utc_now

OWNER_AUTH = {"X-Auth-Token": "test-ai-owner-token"}


@pytest.fixture(autouse=True)
def clean_ai_state():
    old_token = settings.admin_token
    settings.admin_token = "test-ai-owner-token"
    _auth.init_ai_key_store(ai_key_store)
    _auth._auth_failures.clear()
    ledger.reset(100_000.0)
    virtual_engine.orders.clear()
    trigger_service.clear_all()
    if hasattr(feed, "_us") and hasattr(feed._us, "current_prices"):
        feed._us.current_prices["SPY"] = 500.0
    virtual_engine.on_quote(Quote(symbol="SPY", bid=499.5, ask=500.5, last=500.0, volume=1000))
    with ai_key_store._lock:
        ai_key_store._keys.clear()
        ai_key_store._by_prefix.clear()
    with ai_audit_store._lock:
        for tbl in (
            "ai_audit_events",
            "ai_proposals",
            "ai_daily_usage",
            "ai_order_attributions",
        ):
            ai_audit_store._conn.execute(f"DELETE FROM {tbl}")
        ai_audit_store._conn.commit()
    with ai_guard._lock:
        from app.models.ai import AiGlobalControlConfig

        ai_guard._config = AiGlobalControlConfig()
    yield
    trigger_service.clear_all()
    settings.admin_token = old_token


def _set_quote(symbol: str, price: float) -> None:
    if hasattr(feed, "_us") and hasattr(feed._us, "current_prices"):
        feed._us.current_prices[symbol.upper()] = price
    virtual_engine.on_quote(
        Quote(symbol=symbol.upper(), bid=price * 0.999, ask=price * 1.001, last=price, volume=1000)
    )


def _make_isolated_guard():
    key_store = AiKeyStore()
    audit_store = AiAuditStore()
    guard = AiRiskGuard(key_store=key_store, audit_store=audit_store)
    return key_store, audit_store, guard


def test_fx_normalized_order_caps_jpy_and_crypto():
    keys, audit, guard = _make_isolated_guard()
    rec, _ = keys.create_key(
        AiKeyCreateRequest(
            name="fx-bot",
            scopes=["market:read", "portfolio:read", "trade:propose", "trade:execute"],
            policy=AiKeyPolicy(
                execution_mode="auto_strict",
                allowed_markets=["US", "JP", "CRYPTO"],
                max_order_usd=500.0,
                max_daily_volume_usd=5000.0,
                max_position_pct=0.5,
            ),
        )
    )
    principal = AuthPrincipal(
        role="agent",
        auth_via="agent_key",
        key_id=rec.key_id,
        key_name=rec.name,
        scopes=set(rec.scopes),
    )
    portfolio = Portfolio(
        cash=100_000.0,
        buying_power=100_000.0,
        total_equity=100_000.0,
        positions={},
        fx_rates={"USD": 1.0, "JPY": 0.0065},
    )
    jpy_quote = Quote(
        symbol="7203.T",
        bid=2999.0,
        ask=3001.0,
        last=3000.0,
        volume=1000,
        market="JP",
        currency="JPY",
    )
    fx_fn = lambda c: {"USD": 1.0, "JPY": 0.0065}.get(c, 1.0)

    # 100 * 3000 JPY * 0.0065 = $1,950 > $500 max_order_usd -> blocked!
    res_big = guard.evaluate_order(
        principal=principal,
        symbol="7203.T",
        market_opt="JP",
        side=OrderSide.BUY,
        order_type=OrderType.LIMIT,
        quantity=100,
        price=3000.0,
        stop_price=None,
        ai_reason="Toyota breakout",
        confidence=0.8,
        raw_payload={},
        quote=jpy_quote,
        portfolio=portfolio,
        fx_fn=fx_fn,
        client_order_id="fx-1",
    )
    assert res_big.outcome == "block"
    assert res_big.block_code == "AI_MAX_ORDER_USD_EXCEEDED"
    assert pytest.approx(res_big.estimated_usd, rel=1e-2) == 1950.0

    # Crypto fractional quantity within $500 cap passes
    btc_quote = Quote(
        symbol="BTC-USD",
        bid=59990.0,
        ask=60010.0,
        last=60000.0,
        volume=100,
        market="CRYPTO",
        currency="USD",
    )
    res_btc = guard.evaluate_order(
        principal=principal,
        symbol="BTC-USD",
        market_opt="CRYPTO",
        side=OrderSide.BUY,
        order_type=OrderType.LIMIT,
        quantity=0.005,
        price=60000.0,
        stop_price=None,
        ai_reason="BTC pullback entry",
        confidence=0.9,
        raw_payload={},
        quote=btc_quote,
        portfolio=portfolio,
        fx_fn=fx_fn,
        client_order_id="fx-2",
    )
    assert res_btc.outcome == "allow"
    assert pytest.approx(res_btc.estimated_usd, rel=1e-2) == 300.0


def test_7_layer_guard_blocks_all_rule_classes():
    keys, audit, guard = _make_isolated_guard()
    guard.patch_config(AiGlobalPolicyPatchRequest(max_consecutive_rejections=25))
    rec, _ = keys.create_key(
        AiKeyCreateRequest(
            name="strict-rules-bot",
            scopes=["market:read", "portfolio:read", "trade:propose", "trade:execute"],
            policy=AiKeyPolicy(
                execution_mode="auto_strict",
                allowed_markets=["US", "HK"],
                blocked_symbols=["TSLA"],
                allow_short_sell=False,
                allow_margin=False,
                require_reason=True,
                max_order_usd=2000.0,
                max_position_pct=0.05,  # 5% of $10,000 = $500 max position
                max_orders_per_hour=1,
                cooldown_seconds=60,
            ),
        )
    )
    principal = AuthPrincipal(
        role="agent",
        auth_via="agent_key",
        key_id=rec.key_id,
        key_name=rec.name,
        scopes=set(rec.scopes),
    )
    portfolio = Portfolio(
        cash=400.0,
        buying_power=800.0,
        total_equity=10_000.0,
        positions={
            "AAPL": Position(
                symbol="AAPL",
                quantity=2,
                avg_cost=150.0,
                current_price=150.0,
                market_value=300.0,
                unrealized_pnl=0.0,
                unrealized_pnl_pct=0.0,
                market="US",
                currency="USD",
            )
        },
        fx_rates={"USD": 1.0, "HKD": 0.128},
    )
    spy_quote = Quote(symbol="SPY", bid=100.0, ask=100.0, last=100.0, volume=100)

    def _eval(**overrides):
        kwargs = dict(
            principal=principal,
            symbol="SPY",
            market_opt=None,
            side=OrderSide.BUY,
            order_type=OrderType.LIMIT,
            quantity=2,
            price=100.0,
            stop_price=None,
            ai_reason="Trend signal",
            confidence=0.7,
            raw_payload={},
            quote=spy_quote,
            portfolio=portfolio,
            fx_fn=lambda _: 1.0,
            client_order_id="cid-1",
        )
        kwargs.update(overrides)
        return guard.evaluate_order(**kwargs)

    # 3a: Missing reason -> 400
    r = _eval(ai_reason="")
    assert r.status_code == 400 and r.block_code == "AI_REASON_REQUIRED"

    # 3b: Missing client_order_id on execute path -> 400
    r = _eval(client_order_id=None)
    assert r.status_code == 400 and r.block_code == "AI_CLIENT_ORDER_ID_REQUIRED"

    # 4a: Disallowed market -> 403
    r = _eval(symbol="BTC-USD")
    assert r.status_code == 403 and r.block_code == "AI_MARKET_FORBIDDEN"

    # 4b: Blocked symbol -> 403
    r = _eval(symbol="TSLA")
    assert r.status_code == 403 and r.block_code == "AI_SYMBOL_BLOCKED"

    # 4c: Lot size rule violation (0700.HK lot=100) -> 400
    r = _eval(symbol="0700.HK", quantity=15, price=300.0)
    assert r.status_code == 400 and r.block_code == "MARKET_RULE_REJECTED"

    # 6a: Margin forbidden (cash=400, buying $500) -> 403
    r = _eval(quantity=5, price=100.0)
    assert r.status_code == 403 and r.block_code == "AI_MARGIN_FORBIDDEN"

    # 6b: Concentration limit (equity=10000, max_pos_pct=5% => $500; portfolio cash=2000) -> 403
    portfolio_rich = portfolio.model_copy(update={"cash": 2000.0, "buying_power": 2000.0})
    r = _eval(portfolio=portfolio_rich, quantity=6, price=100.0)
    assert r.status_code == 403 and r.block_code == "AI_CONCENTRATION_LIMIT"

    # 6c: Short sell forbidden (AAPL held=2, SELL 3) -> 403
    r = _eval(symbol="AAPL", side=OrderSide.SELL, quantity=3, price=150.0)
    assert r.status_code == 403 and r.block_code == "AI_SHORT_SELL_FORBIDDEN"

    # Reset rejections so circuit doesn't trip while testing rate & cooldown
    guard.reset_circuit(CircuitResetRequest(target_state="CLOSED"))

    # 5a: Cooldown active on AAPL
    audit.log_event(
        actor_role="agent",
        action="order.submit",
        outcome="allowed",
        ai_key_id=rec.key_id,
        symbol="AAPL",
    )
    # 5b: Hourly max_orders_per_hour=1 already reached
    r = _eval(portfolio=portfolio_rich, symbol="MSFT", quantity=1, price=100.0)
    assert r.status_code == 429 and r.block_code == "AI_RATE_LIMIT_EXCEEDED"


def test_dry_run_hitl_approval_drift_and_expiry():
    with TestClient(app) as client:
        create_resp = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "swing-proposer",
                "scopes": ["market:read", "portfolio:read", "trade:propose"],
                "policy": {
                    "execution_mode": "auto_strict",  # Downgraded to HITL because trade:execute absent
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "max_orders_per_hour": 50,
                    "cooldown_seconds": 0,
                },
            },
        )
        assert create_resp.status_code == 201
        raw_key = create_resp.json()["raw_key"]
        key_id = create_resp.json()["key"]["key_id"]
        agent_hdrs = {"X-AI-Key": raw_key}

        # List endpoint must never leak key_hash or raw secret
        listed = client.get("/api/ai/keys", headers=OWNER_AUTH).json()
        assert len(listed) == 1
        assert "key_hash" not in listed[0]
        assert "raw_key" not in listed[0]

        # 1) Dry run passes cleanly with zero side effects
        dry_resp = client.post(
            "/api/orders",
            headers={**agent_hdrs, "X-Dry-Run": "true"},
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 2,
                "ai_reason": "Dry run sizing check",
            },
        )
        assert dry_resp.status_code == 200
        assert dry_resp.json()["dry_run"] is True
        assert client.get("/api/orders", headers=OWNER_AUTH).json() == []

        # 2) Real submission queues HTTP 202 HITL proposal
        hitl_resp = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 2,
                "client_order_id": "agent-prop-1",
                "ai_reason": "Bullish momentum breakout",
                "confidence": 0.84,
            },
        )
        assert hitl_resp.status_code == 202
        prop = hitl_resp.json()["proposal"]
        prop_id = prop["proposal_id"]
        assert prop["status"] == "PENDING"

        # Pending proposal visible via Owner endpoint
        pending = client.get("/api/ai/proposals?status=PENDING", headers=OWNER_AUTH).json()
        assert len(pending) == 1 and pending[0]["proposal_id"] == prop_id

        # 3) Price drift guard rejects approval when quote moved > max_price_drift_pct
        client.patch("/api/ai/policy", headers=OWNER_AUTH, json={"max_price_drift_pct": 1.0})
        ref_px = prop["ref_price"]
        _set_quote("SPY", ref_px * 1.05)
        drift_resp = client.post(
            f"/api/ai/proposals/{prop_id}/approve",
            headers=OWNER_AUTH,
            json={},
        )
        assert drift_resp.status_code == 409
        assert "drifted" in drift_resp.json()["detail"].lower()

        # Approve with force_ignore_drift=True executes & attributes order to AI
        ok_resp = client.post(
            f"/api/ai/proposals/{prop_id}/approve",
            headers=OWNER_AUTH,
            json={"force_ignore_drift": True, "note": "Manual override ok"},
        )
        assert ok_resp.status_code == 200
        ok_body = ok_resp.json()
        assert ok_body["status"] == "EXECUTED"
        assert ok_body["order"]["source"] == "ai"
        assert ok_body["order"]["ai_key_id"] == key_id
        assert ok_body["order"]["ai_proposal_id"] == prop_id

        # Orders & Audit reflect attribution
        orders = client.get("/api/orders", headers=OWNER_AUTH).json()
        assert orders[0]["source"] == "ai"
        audit_data = client.get("/api/ai/audit", headers=OWNER_AUTH).json()
        assert audit_data["stats"]["ai_total"]["orders_count"] == 1

        # 4) Reject & Expiry paths
        r2 = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 1,
                "client_order_id": "agent-prop-2",
                "ai_reason": "Reject test",
            },
        )
        pid2 = r2.json()["proposal"]["proposal_id"]
        rej = client.post(
            f"/api/ai/proposals/{pid2}/reject",
            headers=OWNER_AUTH,
            json={"reason": "Spread too wide"},
        )
        assert rej.status_code == 200 and rej.json()["status"] == "REJECTED"

        r3 = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 1,
                "client_order_id": "agent-prop-3",
                "ai_reason": "Expiry test",
            },
        )
        pid3 = r3.json()["proposal"]["proposal_id"]
        past = (utc_now() - timedelta(minutes=5)).isoformat()
        with ai_audit_store._lock:
            ai_audit_store._conn.execute(
                "UPDATE ai_proposals SET expires_at = ? WHERE proposal_id = ?",
                (past, pid3),
            )
            ai_audit_store._conn.commit()
        exp_resp = client.post(f"/api/ai/proposals/{pid3}/approve", headers=OWNER_AUTH, json={})
        assert exp_resp.status_code == 409
        assert "expired" in exp_resp.json()["detail"].lower()


def test_kill_switch_cancels_ai_orders_triggers_and_proposals():
    with TestClient(app) as client:
        # Ensure predictable quote
        _set_quote("SPY", 500.0)
        create_resp = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "auto-overflow-bot",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_with_overflow_hitl",
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "hitl_threshold_usd": 600,
                    "max_daily_volume_usd": 20000,
                    "cooldown_seconds": 0,
                },
            },
        )
        raw_key = create_resp.json()["raw_key"]
        agent_hdrs = {"X-AI-Key": raw_key}

        # AI resting limit order ($400 <= $600 -> auto executed)
        ai_ord = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "client_order_id": "ks-ord-1",
                "ai_reason": "Deep bid rest",
            },
        )
        assert ai_ord.status_code == 200
        ai_ord_id = ai_ord.json()["order_id"]

        # AI overflow proposal ($1000 > $600 -> HITL 202)
        ai_prop = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 2,
                "price": 500.0,
                "client_order_id": "ks-prop-1",
                "ai_reason": "Large limit",
            },
        )
        assert ai_prop.status_code == 202

        # AI armed trigger ($100 -> auto armed)
        ai_trg = client.post(
            "/api/triggers",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "operator": "gte",
                "threshold": 600.0,
                "side": "BUY",
                "order_type": "LIMIT",
                "limit_price": 100.0,
                "quantity_mode": "fixed",
                "quantity_value": 1,
                "ai_reason": "Breakout trigger",
            },
        )
        assert ai_trg.status_code == 200
        ai_trg_id = ai_trg.json()["id"]

        # Human resting order & human trigger must stay untouched!
        human_ord = client.post(
            "/api/orders",
            headers=OWNER_AUTH,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
            },
        ).json()
        human_trg = client.post(
            "/api/triggers",
            headers=OWNER_AUTH,
            json={
                "symbol": "SPY",
                "operator": "lte",
                "threshold": 300.0,
                "side": "BUY",
                "order_type": "MARKET",
                "quantity_mode": "fixed",
                "quantity_value": 1,
            },
        ).json()

        # Activate Kill Switch with full sweep
        ks_resp = client.post(
            "/api/ai/kill-switch",
            headers=OWNER_AUTH,
            json={
                "active": True,
                "reason": "Market dislocation test",
                "cancel_open_ai_orders": True,
                "cancel_armed_ai_triggers": True,
            },
        )
        assert ks_resp.status_code == 200
        ks_body = ks_resp.json()
        assert ks_body["active"] is True
        assert ks_body["cancelled_orders"] == 1
        assert ks_body["cancelled_triggers"] == 1
        assert ks_body["rejected_proposals"] == 1

        # Verify human order remains resting (PENDING), AI order cancelled
        all_orders = {o["order_id"]: o for o in client.get("/api/orders", headers=OWNER_AUTH).json()}
        assert all_orders[ai_ord_id]["status"] == "CANCELLED"
        assert all_orders[human_ord["order_id"]]["status"] == "PENDING"

        # Verify human trigger armed, AI trigger cancelled
        all_trgs = {t["id"]: t for t in client.get("/api/triggers", headers=OWNER_AUTH).json()}
        assert all_trgs[ai_trg_id]["status"] == "cancelled"
        assert all_trgs[human_trg["id"]]["status"] == "armed"

        # Agent submission blocked with 423 while kill switch is active
        blk = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "client_order_id": "ks-after",
                "ai_reason": "Should fail",
            },
        )
        assert blk.status_code == 423
        assert "AI_KILL_SWITCH_ACTIVE" in blk.json()["detail"]

        # Release Kill Switch -> agent works again
        rel = client.post("/api/ai/kill-switch", headers=OWNER_AUTH, json={"active": False})
        assert rel.status_code == 200 and rel.json()["active"] is False
        ok_after = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "client_order_id": "ks-recovered",
                "ai_reason": "Resumed safely",
            },
        )
        assert ok_after.status_code == 200


def test_three_state_circuit_breaker_rejections_and_drawdown():
    with TestClient(app) as client:
        client.patch("/api/ai/policy", headers=OWNER_AUTH, json={"max_consecutive_rejections": 2})
        raw_key = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "circuit-test-bot",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_strict",
                    "allowed_markets": ["US"],
                    "max_order_usd": 1000.0,
                    "cooldown_seconds": 0,
                },
            },
        ).json()["raw_key"]
        agent_hdrs = {"X-AI-Key": raw_key}

        # Trigger 2 consecutive rejections via broker/policy rejection (e.g., max_order_usd exceeded)
        _set_quote("SPY", 500.0)
        for idx in range(2):
            r = client.post(
                "/api/orders",
                headers=agent_hdrs,
                json={
                    "symbol": "SPY",
                    "side": "BUY",
                    "order_type": "MARKET",
                    "quantity": 10,  # $5000 > $1000 -> counts toward circuit failures
                    "client_order_id": f"cb-fail-{idx}",
                    "ai_reason": "Oversized probe",
                },
            )
            assert r.status_code == 403

        st = client.get("/api/ai/status", headers=OWNER_AUTH).json()
        assert st["circuit_state"] == "OPEN"

        # Normal sized order now blocked with 423 AI_CIRCUIT_OPEN
        blk = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 1,
                "client_order_id": "cb-open-blk",
                "ai_reason": "Normal order during OPEN",
            },
        )
        assert blk.status_code == 423 and "AI_CIRCUIT_OPEN" in blk.json()["detail"]

        # Owner resets to HALF_OPEN -> orders forced through HITL, approve closes circuit!
        rst = client.post(
            "/api/ai/circuit-breaker/reset",
            headers=OWNER_AUTH,
            json={"target_state": "HALF_OPEN", "note": "Probation"},
        )
        assert rst.status_code == 200 and rst.json()["circuit_state"] == "HALF_OPEN"

        half_resp = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 1,
                "client_order_id": "cb-half-1",
                "ai_reason": "Half-open trial",
            },
        )
        assert half_resp.status_code == 202
        pid = half_resp.json()["proposal"]["proposal_id"]
        app_resp = client.post(f"/api/ai/proposals/{pid}/approve", headers=OWNER_AUTH, json={})
        assert app_resp.status_code == 200

        st_after = client.get("/api/ai/status", headers=OWNER_AUTH).json()
        assert st_after["circuit_state"] == "CLOSED"

    # Unit test equity drawdown trip
    _, _, iso_guard = _make_isolated_guard()
    iso_guard.sync_daily_equity_baseline(Portfolio(cash=100_000, buying_power=100_000, total_equity=100_000))
    iso_guard.sync_daily_equity_baseline(Portfolio(cash=94_000, buying_power=94_000, total_equity=94_000))
    assert iso_guard.get_config().circuit_state == "OPEN"


def test_trigger_service_fire_time_secondary_guard(monkeypatch):
    monkeypatch.setattr("app.engine.trigger_service.is_market_open", lambda _m: True)
    with TestClient(app) as client:
        _set_quote("SPY", 500.0)
        created = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "trigger-bot",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_strict",
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "max_daily_volume_usd": 20000,
                    "cooldown_seconds": 0,
                },
            },
        ).json()
        key_id = created["key"]["key_id"]
        agent_hdrs = {"X-AI-Key": created["raw_key"]}

        trg_resp = client.post(
            "/api/triggers",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "operator": "gte",
                "threshold": 520.0,
                "side": "BUY",
                "order_type": "MARKET",
                "quantity_mode": "fixed",
                "quantity_value": 1,
                "ai_reason": "Fire guard test",
            },
        )
        assert trg_resp.status_code == 200
        trg_id = trg_resp.json()["id"]

        # Pause key BEFORE trigger threshold crosses
        client.patch(f"/api/ai/keys/{key_id}", headers=OWNER_AUTH, json={"status": "paused"})
        fired = trigger_service.on_quote(
            Quote(symbol="SPY", bid=525.0, ask=525.0, last=525.0, volume=1000)
        )
        assert len(fired) == 1
        assert fired[0].id == trg_id
        assert fired[0].status == "cancelled"
        assert "Blocked at fire time" in (fired[0].status_reason or "")
        assert client.get("/api/orders", headers=OWNER_AUTH).json() == []

        # Reactivate key & verify legitimate fire attributes order to AI
        client.patch(f"/api/ai/keys/{key_id}", headers=OWNER_AUTH, json={"status": "active"})
        trg_ok_id = client.post(
            "/api/triggers",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "operator": "gte",
                "threshold": 530.0,
                "side": "BUY",
                "order_type": "MARKET",
                "quantity_mode": "fixed",
                "quantity_value": 1,
                "ai_reason": "Legit trigger fire",
            },
        ).json()["id"]
        fired_ok = trigger_service.on_quote(
            Quote(symbol="SPY", bid=535.0, ask=535.0, last=535.0, volume=1000)
        )
        assert fired_ok[0].id == trg_ok_id
        assert fired_ok[0].status == "completed"
        orders = client.get("/api/orders", headers=OWNER_AUTH).json()
        assert len(orders) == 1
        assert orders[0]["source"] == "ai"
        assert orders[0]["ai_key_id"] == key_id


def test_owner_isolation_agent_ownership_and_ws_gating():
    with TestClient(app) as client:
        _set_quote("SPY", 500.0)
        key_a = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "agent-a",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {"execution_mode": "auto_strict", "allowed_markets": ["US"], "cooldown_seconds": 0},
            },
        ).json()
        key_b = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "agent-b",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {"execution_mode": "auto_strict", "allowed_markets": ["US"], "cooldown_seconds": 0},
            },
        ).json()
        key_market_only = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={"name": "reader-only", "scopes": ["market:read"]},
        ).json()
        key_portfolio_only = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={"name": "no-ws-scope", "scopes": ["portfolio:read"]},
        ).json()

        hdrs_a = {"X-AI-Key": key_a["raw_key"]}
        hdrs_b = {"X-AI-Key": key_b["raw_key"]}

        # Agent CANNOT login, reset portfolio, or manage /api/ai/* even with all scopes
        assert client.post("/api/auth/login", headers=hdrs_a).status_code == 403
        assert client.post("/api/portfolio/reset", headers=hdrs_a).status_code == 403
        assert client.get("/api/ai/status", headers=hdrs_a).status_code == 403
        assert client.post("/api/ai/kill-switch", headers=hdrs_a, json={"active": True}).status_code == 403

        # Cross-agent cancellation isolation (order & trigger)
        ord_a = client.post(
            "/api/orders",
            headers=hdrs_a,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "client_order_id": "iso-1",
                "ai_reason": "Agent A order",
            },
        ).json()["order_id"]
        assert client.delete(f"/api/orders/{ord_a}", headers=hdrs_b).status_code == 403
        assert client.delete(f"/api/orders/{ord_a}", headers=hdrs_a).status_code == 200

        trg_a = client.post(
            "/api/triggers",
            headers=hdrs_a,
            json={
                "symbol": "SPY",
                "operator": "gte",
                "threshold": 600.0,
                "side": "BUY",
                "order_type": "MARKET",
                "quantity_mode": "fixed",
                "quantity_value": 1,
                "ai_reason": "Agent A trigger",
            },
        ).json()["id"]
        assert client.patch(f"/api/triggers/{trg_a}", headers=hdrs_b, json={"status": "paused"}).status_code == 403
        assert client.delete(f"/api/triggers/{trg_a}", headers=hdrs_b).status_code == 403
        assert client.delete(f"/api/triggers/{trg_a}", headers=hdrs_a).status_code == 200

        # WS without market:read closes 4403
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with client.websocket_connect("/ws") as ws:
                ws.send_json({"action": "AUTH", "token": key_portfolio_only["raw_key"]})
                ws.receive_json()
        assert exc_info.value.code == 4403

        # WS with market:read only skips PORTFOLIO_SNAPSHOT and subscribes cleanly
        with client.websocket_connect("/ws") as ws:
            ws.send_json({"action": "AUTH", "token": key_market_only["raw_key"]})
            ws.send_json({"action": "SUBSCRIBE", "symbol": "SPY"})
            frame = ws.receive_json()
            assert frame["type"] != "PORTFOLIO_SNAPSHOT"


def test_pricing_fx_percent_trigger_and_market_open_guard(monkeypatch):
    # 1. _resolve_ref_price ignores stop_price on MARKET & TRAILING_STOP and uses max on STOP;
    #    uses last when book_available=False and ask/bid when book_available=True.
    q_nobook = Quote(symbol="SPY", bid=499.0, ask=501.0, last=500.0, book_available=False)
    q_book = Quote(symbol="SPY", bid=499.0, ask=501.0, last=500.0, book_available=True)
    assert (
        AiRiskGuard._resolve_ref_price(
            side=OrderSide.BUY,
            order_type=OrderType.MARKET,
            limit_price=None,
            stop_price=50.0,
            quote=q_nobook,
        )
        == 500.0
    )
    assert (
        AiRiskGuard._resolve_ref_price(
            side=OrderSide.BUY,
            order_type=OrderType.MARKET,
            limit_price=None,
            stop_price=50.0,
            quote=q_book,
        )
        == 501.0
    )
    assert (
        AiRiskGuard._resolve_ref_price(
            side=OrderSide.BUY,
            order_type=OrderType.STOP,
            limit_price=520.0,
            stop_price=515.0,
            quote=q_book,
        )
        == 520.0
    )

    # 2. Fail closed when FX rate is unknown/0 for non-USD market
    ks, audit, guard = _make_isolated_guard()
    rec, _ = ks.create_key(
        AiKeyCreateRequest(
            name="fx-fail-closed",
            scopes=["trade:propose", "trade:execute"],
            policy=AiKeyPolicy(
                execution_mode="auto_strict",
                allowed_markets=["HK"],
                max_order_usd=50_000,
                cooldown_seconds=0,
            ),
        )
    )
    res_fx = guard.evaluate_order(
        principal=AuthPrincipal(role="agent", auth_via="agent_key", scopes=rec.scopes, key_id=rec.key_id, key_name=rec.name),
        raw_payload={"symbol": "0700.HK", "side": "BUY", "order_type": "LIMIT", "quantity": 100, "price": 400.0, "client_order_id": "fx-missing"},
        symbol="0700.HK",
        market_opt="HK",
        side=OrderSide.BUY,
        order_type=OrderType.LIMIT,
        quantity=100,
        price=400.0,
        stop_price=None,
        ai_reason="HK check",
        confidence=0.9,
        quote=Quote(symbol="0700.HK", bid=400.0, ask=400.0, last=400.0, market="HK", currency="HKD"),
        portfolio=Portfolio(cash=100_000, buying_power=100_000, total_equity=100_000, fx_rates={"USD": 1.0}),
        fx_fn=lambda c: 1.0 if c == "USD" else 0.0,
        client_order_id="fx-missing",
    )
    assert res_fx.outcome == "block" and res_fx.block_code == "FX_RATE_UNAVAILABLE"

    # 3. MARKET/TRAILING_STOP with stop_price rejected, percent SELL trigger uses held position,
    #    closed market retains pre-threshold baseline, HALF_OPEN blocks auto trigger & re-opens on reject
    with TestClient(app) as client:
        _set_quote("SPY", 500.0)
        created = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "pct-seller",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_strict",
                    "allowed_markets": ["US"],
                    "max_order_usd": 1500,
                    "max_daily_volume_usd": 2000,
                    "max_position_pct": 1.0,
                    "cooldown_seconds": 0,
                },
            },
        ).json()
        agent_hdrs = {"X-AI-Key": created["raw_key"]}

        # stop_price on MARKET rejected cleanly (400)
        bad_mkt = client.post(
            "/api/orders",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "MARKET",
                "quantity": 1,
                "stop_price": 10.0,
                "client_order_id": "bad-stop",
                "ai_reason": "Should fail",
            },
        )
        assert bad_mkt.status_code == 400 and "MARKET_RULE_REJECTED" in bad_mkt.json()["detail"]

        # Seed a 2-share ($1000) long position
        assert (
            client.post(
                "/api/orders",
                headers=OWNER_AUTH,
                json={"symbol": "SPY", "side": "BUY", "order_type": "MARKET", "quantity": 2},
            ).status_code
            == 200
        )

        # SELL 100% trigger ($1000 <= $1500 max_order_usd, even though portfolio equity is ~$100,000!)
        monkeypatch.setattr("app.engine.trigger_service.is_market_open", lambda _m: False)
        trg = client.post(
            "/api/triggers",
            headers=agent_hdrs,
            json={
                "symbol": "SPY",
                "operator": "gte",
                "threshold": 520.0,
                "side": "SELL",
                "order_type": "MARKET",
                "quantity_mode": "percent",
                "quantity_value": 100,
                "ai_reason": "Take profit 100% of SPY",
            },
        )
        assert trg.status_code == 200
        trg_id = trg.json()["id"]

        # Pre-threshold baseline below 520, then cross while market is closed -> must NOT burn or lose prev
        trigger_service.on_quote(Quote(symbol="SPY", bid=510.0, ask=510.0, last=510.0, volume=100))
        closed_fired = trigger_service.on_quote(
            Quote(symbol="SPY", bid=525.0, ask=525.0, last=525.0, volume=100)
        )
        assert closed_fired == []

        # Market opens -> same quote now fires cleanly!
        monkeypatch.setattr("app.engine.trigger_service.is_market_open", lambda _m: True)
        open_fired = trigger_service.on_quote(
            Quote(symbol="SPY", bid=525.0, ask=525.0, last=525.0, volume=100)
        )
        assert len(open_fired) == 1 and open_fired[0].id == trg_id and open_fired[0].status == "completed"

        # Verify HALF_OPEN blocks autonomous triggers and re-opens on rejection
        client.patch("/api/ai/policy", headers=OWNER_AUTH, json={"max_consecutive_rejections": 5})
        ai_guard.reset_circuit(CircuitResetRequest(target_state="HALF_OPEN", note="test"))
        ai_guard.record_rejection_outcome(created["key"]["key_id"])
        assert ai_guard.get_config().circuit_state == "OPEN"


def test_concurrent_approve_limit_drift_and_isolation(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    with TestClient(app) as client:
        _set_quote("SPY", 500.0)
        key_a = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "agent-a",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_with_overflow_hitl",
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "hitl_threshold_usd": 450,
                    "cooldown_seconds": 0,
                },
            },
        ).json()
        key_b = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "agent-b",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_strict",
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "cooldown_seconds": 0,
                },
            },
        ).json()
        hdrs_a = {"X-AI-Key": key_a["raw_key"]}
        hdrs_b = {"X-AI-Key": key_b["raw_key"]}

        # Cross-agent client_order_id isolation: same client_order_id creates distinct orders
        r_a = client.post(
            "/api/orders",
            headers=hdrs_a,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "client_order_id": "shared-cid",
                "ai_reason": "Agent A",
            },
        )
        r_b = client.post(
            "/api/orders",
            headers=hdrs_b,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 101.0,
                "client_order_id": "shared-cid",
                "ai_reason": "Agent B",
            },
        )
        assert r_a.status_code == 200 and r_b.status_code == 200
        assert r_a.json()["order_id"] != r_b.json()["order_id"]

        # Dip-buy LIMIT proposal ($400 when spot=$500, total=$800 > $450 HITL)
        prop_resp = client.post(
            "/api/orders",
            headers=hdrs_a,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 2,
                "price": 400.0,
                "client_order_id": "dip-prop",
                "ai_reason": "Dip buy",
            },
        )
        assert prop_resp.status_code == 202
        prop = prop_resp.json()["proposal"]
        pid = prop["proposal_id"]
        assert prop["quote_ref_price"] == 500.0

        # Concurrent approve calls -> exactly 1 EXECUTED (200) and 1 CONFLICT (409)
        def _approve():
            return client.post(f"/api/ai/proposals/{pid}/approve", headers=OWNER_AUTH, json={}).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = sorted(list(pool.map(lambda _: _approve(), range(2))))
        assert statuses == [200, 409]

        # Idempotent retry of the approved proposal's client_order_id replays the executed order
        replay = client.post(
            "/api/orders",
            headers=hdrs_a,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 2,
                "price": 400.0,
                "client_order_id": "dip-prop",
                "ai_reason": "Retry after approval",
            },
        )
        assert replay.status_code == 200 and replay.json()["ai_proposal_id"] == pid

        # Pending proposal cannot be approved once issuing key is paused
        prop2 = client.post(
            "/api/orders",
            headers=hdrs_a,
            json={
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 2,
                "price": 400.0,
                "client_order_id": "pause-check",
                "ai_reason": "Check pause",
            },
        ).json()["proposal"]["proposal_id"]
        client.patch(f"/api/ai/keys/{key_a['key']['key_id']}", headers=OWNER_AUTH, json={"status": "paused"})
        paused_app = client.post(f"/api/ai/proposals/{prop2}/approve", headers=OWNER_AUTH, json={})
        assert paused_app.status_code == 403 and "AI_KEY_INACTIVE" in paused_app.json()["detail"]

        # Closing SELL order updates realized_pnl_usd in attribution & portfolio reset rebaselines daily equity
        assert (
            client.post(
                "/api/orders",
                headers=hdrs_b,
                json={
                    "symbol": "SPY",
                    "side": "BUY",
                    "order_type": "MARKET",
                    "quantity": 1,
                    "client_order_id": "open-b",
                    "ai_reason": "Open long",
                },
            ).status_code
            == 200
        )
        _set_quote("SPY", 520.0)
        assert (
            client.post(
                "/api/orders",
                headers=hdrs_b,
                json={
                    "symbol": "SPY",
                    "side": "SELL",
                    "order_type": "MARKET",
                    "quantity": 1,
                    "client_order_id": "close-b",
                    "ai_reason": "Take profit",
                },
            ).status_code
            == 200
        )
        audit_stats = client.get("/api/ai/audit", headers=OWNER_AUTH).json()["stats"]
        assert audit_stats["ai_total"]["realized_pnl_usd"] != 0.0

        # Portfolio reset from $100k -> $10k re-baselines day_start_equity without tripping drawdown circuit
        assert (
            client.post("/api/portfolio/reset", headers=OWNER_AUTH, json={"initial_capital": 10000.0}).status_code
            == 200
        )
        st_after_reset = client.get("/api/ai/status", headers=OWNER_AUTH).json()
        assert st_after_reset["circuit_state"] == "CLOSED"
        assert st_after_reset["day_start_equity"] == 10000.0


def test_parallel_agent_orders_serialized_respect_hourly_and_cash_caps():
    from concurrent.futures import ThreadPoolExecutor

    with TestClient(app) as client:
        _set_quote("SPY", 100.0)
        created = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "parallel-cap-agent",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_strict",
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "max_daily_volume_usd": 5000,
                    "max_orders_per_hour": 2,
                    "cooldown_seconds": 0,
                },
            },
        ).json()
        hdrs = {"X-AI-Key": created["raw_key"]}

        def _submit(i: int) -> int:
            return client.post(
                "/api/orders",
                headers=hdrs,
                json={
                    "symbol": "SPY",
                    "side": "BUY",
                    "order_type": "MARKET",
                    "quantity": 1,
                    "client_order_id": f"par-{i}",
                    "ai_reason": f"Parallel order {i}",
                },
            ).status_code

        with ThreadPoolExecutor(max_workers=4) as pool:
            codes = sorted(list(pool.map(_submit, range(4))))
        assert codes == [200, 200, 429, 429]


def test_cross_symbol_open_market_buy_prices_with_quote_fn():
    from app.models.trading import Order

    keys, _, guard = _make_isolated_guard()
    rec, _ = keys.create_key(
        AiKeyCreateRequest(
            name="x-sym-res",
            scopes=["market:read", "portfolio:read", "trade:propose", "trade:execute"],
            policy=AiKeyPolicy(
                execution_mode="auto_strict",
                allowed_markets=["US"],
                allow_margin=False,
                max_order_usd=5000.0,
                max_daily_volume_usd=10000.0,
                max_position_pct=1.0,
                cooldown_seconds=0,
            ),
        )
    )
    principal = AuthPrincipal(role="agent", auth_via="agent_key", key_id=rec.key_id, key_name=rec.name, scopes=set(rec.scopes))
    portfolio = Portfolio(
        cash=2000.50,
        buying_power=4001.00,
        total_equity=2000.50,
        positions={},
    )
    open_nvda = Order(
        order_id="ord_nvda_open",
        symbol="NVDA",
        side=OrderSide.BUY,
        order_type=OrderType.MARKET,
        quantity=10.0,
        price=None,
    )
    quotes = {
        "NVDA": Quote(symbol="NVDA", bid=199.5, ask=200.0, last=200.0),
        "SPY": Quote(symbol="SPY", bid=1.99, ask=2.00, last=2.00),
    }
    res = guard.evaluate_order(
        principal=principal,
        raw_payload={"symbol": "SPY"},
        symbol="SPY",
        market_opt="US",
        side=OrderSide.BUY,
        order_type=OrderType.MARKET,
        quantity=1.0,
        price=None,
        stop_price=None,
        ai_reason="Cross-symbol cash check",
        confidence=0.9,
        quote=quotes["SPY"],
        portfolio=portfolio,
        fx_fn=lambda _c: 1.0,
        open_orders=[open_nvda],
        quote_fn=lambda sym: quotes.get(sym.upper()),
        client_order_id="cid-x-sym",
    )
    assert res.outcome == "block"
    assert res.block_code == "AI_MARGIN_FORBIDDEN"


def test_drawdown_reset_circuit_rebaselines_day_start_equity():
    with TestClient(app) as client:
        # Trip circuit breaker by syncing drawdown on $90k vs $100k start
        with ai_guard._lock:
            ai_guard._config.day_anchor_utc = utc_now().strftime("%Y-%m-%d")
            ai_guard._config.day_start_equity = 100_000.0
        with ledger._lock:
            ledger.portfolio.cash = 90_000.0
        ai_guard.sync_daily_equity_baseline(ledger.get_portfolio())
        assert ai_guard.get_config().circuit_state == "OPEN"

        # Reset circuit via API passes current $90k portfolio and must NOT snap back to OPEN
        reset_resp = client.post(
            "/api/ai/circuit-breaker/reset",
            headers=OWNER_AUTH,
            json={"target_state": "CLOSED", "note": "Acknowledge loss"},
        )
        assert reset_resp.status_code == 200
        assert reset_resp.json()["circuit_state"] == "CLOSED"

        st_resp = client.get("/api/ai/status", headers=OWNER_AUTH)
        assert st_resp.status_code == 200
        body = st_resp.json()
        assert body["circuit_state"] == "CLOSED"
        assert body["day_start_equity"] == 90_000.0


def test_model_context_hides_position_without_portfolio_read_scope():
    with TestClient(app) as client:
        _set_quote("SPY", 500.0)
        # Owner establishes a SPY position
        assert (
            client.post(
                "/api/orders",
                headers=OWNER_AUTH,
                json={"symbol": "SPY", "side": "BUY", "order_type": "MARKET", "quantity": 2},
            ).status_code
            == 200
        )
        market_only = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "market-reader",
                "scopes": ["market:read"],
                "policy": {"allowed_markets": ["US"]},
            },
        ).json()
        with_portfolio = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "full-reader",
                "scopes": ["market:read", "portfolio:read"],
                "policy": {"allowed_markets": ["US"]},
            },
        ).json()

        r_mkt = client.get("/api/market/model-context?symbol=SPY", headers={"X-AI-Key": market_only["raw_key"]})
        r_full = client.get("/api/market/model-context?symbol=SPY", headers={"X-AI-Key": with_portfolio["raw_key"]})
        assert r_mkt.status_code == 200 and r_mkt.json()["current_position"] is None
        assert r_full.status_code == 200 and r_full.json()["current_position"]["shares"] == 2.0


def test_synchronous_virtual_ai_fill_carries_attribution_inside_fill_listener():
    observed = []

    def _capture(trade, order):
        observed.append((order.source, order.ai_key_id, order.ai_reason))

    virtual_engine.register_fill_listener(_capture)
    try:
        with TestClient(app) as client:
            _set_quote("SPY", 500.0)
            key = client.post(
                "/api/ai/keys",
                headers=OWNER_AUTH,
                json={
                    "name": "us-sync-agent",
                    "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                    "policy": {
                        "execution_mode": "auto_strict",
                        "allowed_markets": ["US"],
                        "max_order_usd": 20000,
                        "cooldown_seconds": 0,
                    },
                },
            ).json()
            resp = client.post(
                "/api/orders",
                headers={"X-AI-Key": key["raw_key"]},
                json={
                    "symbol": "SPY",
                    "side": "BUY",
                    "order_type": "MARKET",
                    "quantity": 1,
                    "client_order_id": "us-sync-1",
                    "ai_reason": "US sync attribution test",
                },
            )
            assert resp.status_code == 200
            assert observed, "Synchronous fill listener must fire on virtual market fill"
            src, kid, rsn = observed[-1]
            assert src == "ai"
            assert kid == key["key"]["key_id"]
            assert rsn == "US sync attribution test"
            attr = ai_audit_store.get_order_attribution(resp.json()["order_id"])
            assert attr is not None and attr["source"] == "ai"
    finally:
        if _capture in virtual_engine.fill_listeners:
            virtual_engine.fill_listeners.remove(_capture)


def test_trigger_fire_syncs_allow_margin_and_checks_open_order_reservations():
    from types import SimpleNamespace
    from app.models.trading import Order

    keys, _, guard = _make_isolated_guard()
    rec, _ = keys.create_key(
        AiKeyCreateRequest(
            name="trg-fire-guard",
            scopes=["market:read", "portfolio:read", "trade:propose", "trade:execute"],
            policy=AiKeyPolicy(
                execution_mode="auto_strict",
                allowed_markets=["US"],
                allow_margin=False,
                allow_short_sell=False,
                max_order_usd=5000.0,
                max_daily_volume_usd=10000.0,
                max_position_pct=0.90,
                cooldown_seconds=0,
            ),
        )
    )
    portfolio = Portfolio(
        cash=1000.0,
        buying_power=4000.0,
        total_equity=2000.0,
        positions={},
    )
    # Trigger seeded with stale allow_margin=None should be synced to False from live policy.
    trg = SimpleNamespace(
        source="ai",
        ai_key_id=rec.key_id,
        symbol="SPY",
        side=OrderSide.BUY,
        order_type=OrderType.LIMIT,
        limit_price=100.0,
        threshold=100.0,
        quantity_mode="percent",
        quantity_value=50.0,
        allow_margin=None,
    )
    # With no open orders: 50% of cash $1000 = $500 <= $1000 cash -> allowed & synced.
    err_ok = guard.check_trigger_execution(
        trg,
        portfolio=portfolio,
        quote=Quote(symbol="SPY", bid=99.0, ask=101.0, last=100.0),
        fx_fn=lambda _c: 1.0,
        open_orders=[],
    )
    assert err_ok is None
    assert trg.allow_margin is False

    # With an open BUY committing $700 cash -> $500 > $300 uncommitted cash -> blocked.
    open_order = Order(
        order_id="ord_open_qqq",
        symbol="QQQ",
        side=OrderSide.BUY,
        order_type=OrderType.LIMIT,
        quantity=7.0,
        price=100.0,
    )
    err_blocked = guard.check_trigger_execution(
        trg,
        portfolio=portfolio,
        quote=Quote(symbol="SPY", bid=99.0, ask=101.0, last=100.0),
        fx_fn=lambda _c: 1.0,
        open_orders=[open_order],
    )
    assert err_blocked is not None and "uncommitted cash" in err_blocked
