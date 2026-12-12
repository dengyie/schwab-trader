"""Tests for the MCP 2024-11-05 JSON-RPC server & REST dispatcher."""
from __future__ import annotations

import json
import os
from typing import Any, Dict, Optional

import pytest
from fastapi.testclient import TestClient

os.environ["BROKER_PROVIDER"] = "virtual"
os.environ["MARKET_DATA_PROVIDER"] = "simulation"
os.environ["FX_ENABLED"] = "0"
os.environ["INTL_MARKET_DATA"] = "0"

from app.core import auth as _auth
from app.core.config import settings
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
from app.mcp_server import MCP_PROTOCOL_VERSION, AiMcpDispatcher
from app.models.ai import AiGlobalControlConfig
from app.models.trading import Quote

OWNER_AUTH = {"X-Auth-Token": "test-mcp-owner-token"}


@pytest.fixture(autouse=True)
def clean_mcp_state():
    old_token = settings.admin_token
    settings.admin_token = "test-mcp-owner-token"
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
        ai_guard._config = AiGlobalControlConfig()
    yield
    trigger_service.clear_all()
    settings.admin_token = old_token


def _make_client_caller(client: TestClient, base_headers: Dict[str, str]):
    def _call(
        method: str,
        path: str,
        data: Optional[Dict[str, Any]],
        extra_headers: Optional[Dict[str, str]],
    ) -> tuple[int, Any]:
        hdrs = {**base_headers, **(extra_headers or {})}
        if method == "GET":
            resp = client.get(path, params=data or None, headers=hdrs)
        elif method == "DELETE":
            resp = client.delete(path, headers=hdrs)
        else:
            resp = client.request(method, path, json=data or {}, headers=hdrs)
        try:
            body = resp.json()
        except Exception:
            body = resp.text
        return resp.status_code, body

    return _call


def test_mcp_protocol_lifecycle_and_tool_execution():
    with TestClient(app) as client:
        if hasattr(feed, "_us") and hasattr(feed._us, "current_prices"):
            feed._us.current_prices["SPY"] = 500.0
        virtual_engine.on_quote(Quote(symbol="SPY", bid=499.5, ask=500.5, last=500.0, volume=1000))
        created = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={
                "name": "claude-mcp",
                "scopes": ["market:read", "portfolio:read", "trade:propose", "trade:execute"],
                "policy": {
                    "execution_mode": "auto_with_overflow_hitl",
                    "allowed_markets": ["US"],
                    "max_order_usd": 5000,
                    "hitl_threshold_usd": 600,
                    "cooldown_seconds": 0,
                },
            },
        ).json()
        dispatcher = AiMcpDispatcher(_make_client_caller(client, {"X-AI-Key": created["raw_key"]}))

        # 1. initialize / ping / notifications / unknown method
        init_res = dispatcher.handle_jsonrpc({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        assert init_res is not None
        assert init_res["result"]["protocolVersion"] == MCP_PROTOCOL_VERSION

        notif = dispatcher.handle_jsonrpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
        assert notif is None

        ping_res = dispatcher.handle_jsonrpc({"jsonrpc": "2.0", "id": 2, "method": "ping"})
        assert ping_res == {"jsonrpc": "2.0", "id": 2, "result": {}}

        unk_res = dispatcher.handle_jsonrpc({"jsonrpc": "2.0", "id": 3, "method": "foo/bar"})
        assert unk_res["error"]["code"] == -32601

        # 2. tools/list
        tools_res = dispatcher.handle_jsonrpc({"jsonrpc": "2.0", "id": 4, "method": "tools/list"})
        tool_names = {t["name"] for t in tools_res["result"]["tools"]}
        assert tool_names == {
            "get_markets",
            "get_market_context",
            "get_orderbook_depth",
            "get_portfolio",
            "list_orders",
            "list_triggers",
            "propose_or_place_order",
            "propose_or_place_trigger",
            "cancel_my_order",
        }

        def _call_tool(name: str, args: Dict[str, Any], req_id: int = 10) -> Dict[str, Any]:
            r = dispatcher.handle_jsonrpc(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": {"name": name, "arguments": args},
                }
            )
            assert r is not None
            res = r["result"]
            payload = json.loads(res["content"][0]["text"])
            return {"isError": res["isError"], **payload}

        # 3. Market & portfolio reads
        mkts = _call_tool("get_markets", {})
        assert not mkts["isError"] and mkts["http_status"] == 200
        assert len(mkts["data"]["markets"]) == 5

        ctx = _call_tool("get_market_context", {"symbol": "SPY", "market": "US"})
        assert not ctx["isError"] and ctx["http_status"] == 200

        depth = _call_tool("get_orderbook_depth", {"symbol": "SPY"})
        assert not depth["isError"] and depth["http_status"] == 200

        port = _call_tool("get_portfolio", {})
        assert not port["isError"] and port["http_status"] == 200

        # 4. dry_run + HITL queued + auto limit order + cancel_my_order
        dry = _call_tool(
            "propose_or_place_order",
            {
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "ai_reason": "MCP dry run",
                "dry_run": True,
            },
        )
        assert not dry["isError"] and dry["data"]["dry_run"] is True

        queued = _call_tool(
            "propose_or_place_order",
            {
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 2,
                "price": 500.0,  # $1000 > $600 hitl_threshold_usd
                "ai_reason": "MCP overflow HITL",
            },
        )
        assert not queued["isError"] and queued["http_status"] == 202
        assert queued["data"]["status"] == "pending_approval"

        placed = _call_tool(
            "propose_or_place_order",
            {
                "symbol": "SPY",
                "side": "BUY",
                "order_type": "LIMIT",
                "quantity": 1,
                "price": 100.0,
                "ai_reason": "MCP direct rest order",
            },
        )
        assert not placed["isError"] and placed["http_status"] == 200
        ord_id = placed["data"]["order_id"]

        orders = _call_tool("list_orders", {})
        assert not orders["isError"] and len(orders["data"]) == 1

        trig_dry = _call_tool(
            "propose_or_place_trigger",
            {
                "symbol": "SPY",
                "operator": "gte",
                "threshold": 550.0,
                "side": "BUY",
                "order_type": "LIMIT",
                "limit_price": 100.0,
                "quantity_value": 1,
                "ai_reason": "MCP trigger dry run",
                "dry_run": True,
            },
        )
        assert not trig_dry["isError"] and trig_dry["data"]["dry_run"] is True

        trigs = _call_tool("list_triggers", {})
        assert not trigs["isError"]

        cancelled = _call_tool("cancel_my_order", {"order_id": ord_id})
        assert not cancelled["isError"] and cancelled["http_status"] == 200

        # 5. Scope rejection is surfaced cleanly as MCP tool error
        ro_key = client.post(
            "/api/ai/keys",
            headers=OWNER_AUTH,
            json={"name": "read-only-mcp", "scopes": ["market:read"]},
        ).json()["raw_key"]
        ro_dispatcher = AiMcpDispatcher(_make_client_caller(client, {"X-AI-Key": ro_key}))
        ro_port = ro_dispatcher.handle_jsonrpc(
            {
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {"name": "get_portfolio", "arguments": {}},
            }
        )["result"]
        assert ro_port["isError"] is True
        assert json.loads(ro_port["content"][0]["text"])["http_status"] == 403


def test_mcp_edge_cases_trail_params_traversal_and_http_errors():
    import httpx

    calls = []

    def stub_caller(method, path, data, extra_headers):
        calls.append((method, path, data, extra_headers))
        if path == "/api/fail":
            raise httpx.ConnectError("connection refused")
        return 200, {"ok": True, "path": path, "payload": data}

    dispatcher = AiMcpDispatcher(stub_caller)

    # Non-dict JSON-RPC payload / bad params / bad arguments
    assert dispatcher.handle_jsonrpc([])["error"]["code"] == -32600  # type: ignore[arg-type]
    bad_params = dispatcher.handle_jsonrpc({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": []})
    assert bad_params["error"]["code"] == -32602
    bad_args = dispatcher.handle_jsonrpc(
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "list_orders", "arguments": "bad"}}
    )
    assert bad_args["error"]["code"] == -32602

    # Path traversal guards on cancel_my_order
    for bad_id in ("../triggers/1", "ord/1", "ord\\2", "   ", "a..b"):
        res = dispatcher.handle_jsonrpc(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "cancel_my_order", "arguments": {"order_id": bad_id}},
            }
        )["result"]
        assert res["isError"] is True
    assert len(calls) == 0

    # Trailing-stop fields & trigger TIF/OCO forwarding
    trail_res = dispatcher.handle_jsonrpc(
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "propose_or_place_order",
                "arguments": {
                    "symbol": "SPY",
                    "side": "SELL",
                    "order_type": "TRAILING_STOP",
                    "quantity": 1,
                    "trail_value": 2.5,
                    "trail_type": "percent",
                    "ai_reason": "Protect upside",
                    "dry_run": True,
                },
            },
        }
    )["result"]
    assert trail_res["isError"] is False
    assert calls[-1][2]["trail_value"] == 2.5
    assert calls[-1][2]["trail_type"] == "percent"

    trg_res = dispatcher.handle_jsonrpc(
        {
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "propose_or_place_trigger",
                "arguments": {
                    "symbol": "SPY",
                    "operator": "gte",
                    "threshold": 550.0,
                    "side": "BUY",
                    "order_type": "MARKET",
                    "quantity_value": 1,
                    "time_in_force": "GTC",
                    "linked_trigger_id": "trg-oco-1",
                    "ai_reason": "Breakout",
                },
            },
        }
    )["result"]
    assert trg_res["isError"] is False
    assert calls[-1][2]["time_in_force"] == "GTC"
    assert calls[-1][2]["linked_trigger_id"] == "trg-oco-1"

    # Missing required argument + httpx.HTTPError handled gracefully as isError=True
    miss_res = dispatcher.handle_jsonrpc(
        {
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {"name": "get_market_context", "arguments": {}},
        }
    )["result"]
    assert miss_res["isError"] is True

    def failing_caller(method, path, data, extra_headers):
        raise httpx.ConnectError("upstream down")

    err_disp = AiMcpDispatcher(failing_caller)
    http_err_res = err_disp.handle_jsonrpc(
        {
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {"name": "list_orders", "arguments": {}},
        }
    )["result"]
    assert http_err_res["isError"] is True
    assert "upstream down" in http_err_res["content"][0]["text"]
