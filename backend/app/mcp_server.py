"""
Model Context Protocol (MCP) 2024-11-05 JSON-RPC 2.0 server & tool dispatcher.

All tool executions route directly through the platform's REST endpoints using a
scoped ``X-AI-Key`` (``stk_agent_...``), ensuring every read/propose/execute call
is subject to the exact same Scoped Auth, 7-layer FX risk guardrails, HITL
approval queue, Kill Switch, and SQLite audit logging.

Usage (stdio transport for Claude Desktop / Cursor / OpenClaw):
  SCHWAB_AI_KEY="stk_agent_..." python -m app.mcp_server --base-url https://trader.mangoqwq.com
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.parse
import uuid
from typing import Any, Callable, Dict, List, Optional

import httpx

MCP_PROTOCOL_VERSION = "2024-11-05"

MCP_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "get_markets",
        "description": "List all 5 supported markets (US, HK, JP, CN, CRYPTO), sessions, lot sizes, ticks, and live FX rates.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "get_market_context",
        "description": "Fetch live quote, Cutler RSI-14, SMA-20, recent log returns, and open position context for a symbol.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker or pair, e.g. NVDA, 0700.HK, 7203.T, 600519.SS, BTC-USD"},
                "market": {"type": "string", "description": "Optional market code hint: US, HK, JP, CN, CRYPTO"},
            },
            "required": ["symbol"],
            "additionalProperties": False,
        },
    },
    {
        "name": "get_orderbook_depth",
        "description": "Fetch current L2 orderbook bids/asks and spread metrics for a symbol.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string"},
                "market": {"type": "string"},
            },
            "required": ["symbol"],
            "additionalProperties": False,
        },
    },
    {
        "name": "get_portfolio",
        "description": "Fetch unified portfolio equity, cash, buying power, FX rates, and multi-market positions (requires portfolio:read).",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_orders",
        "description": "List working and historical orders with source/AI attribution metadata (requires portfolio:read).",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_triggers",
        "description": "List server-managed persistent conditional/TP/SL triggers (requires portfolio:read).",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "propose_or_place_order",
        "description": (
            "Submit an order through the AI Risk Guard. Depending on Agent Key policy & notional USD size, "
            "it returns a dry-run estimate, queues a HITL proposal (HTTP 202), or places an autonomous order."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string"},
                "market": {"type": "string"},
                "side": {"type": "string", "enum": ["BUY", "SELL"]},
                "order_type": {"type": "string", "enum": ["MARKET", "LIMIT", "STOP", "TRAILING_STOP"], "default": "LIMIT"},
                "quantity": {"type": "number", "exclusiveMinimum": 0},
                "price": {"type": "number"},
                "stop_price": {"type": "number"},
                "trail_value": {"type": "number", "exclusiveMinimum": 0},
                "trail_type": {"type": "string", "enum": ["percent", "absolute"]},
                "time_in_force": {"type": "string", "enum": ["DAY", "GTC"], "default": "GTC"},
                "client_order_id": {"type": "string", "description": "Optional idempotency key; generated automatically if omitted"},
                "ai_reason": {"type": "string", "description": "Concise thesis explaining why this order is proposed"},
                "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                "dry_run": {"type": "boolean", "default": False},
            },
            "required": ["symbol", "side", "order_type", "quantity", "ai_reason"],
            "additionalProperties": False,
        },
    },
    {
        "name": "propose_or_place_trigger",
        "description": "Create a server-side persistent price trigger or OCO leg subject to AI Risk Guard and HITL/fire-time checks.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string"},
                "market": {"type": "string"},
                "trigger_type": {"type": "string", "enum": ["conditional", "takeProfit", "stopLoss"], "default": "conditional"},
                "price_source": {"type": "string", "enum": ["last", "bid", "ask", "mid"], "default": "last"},
                "operator": {"type": "string", "enum": ["gte", "lte"]},
                "threshold": {"type": "number", "exclusiveMinimum": 0},
                "side": {"type": "string", "enum": ["BUY", "SELL"]},
                "order_type": {"type": "string", "enum": ["MARKET", "LIMIT"], "default": "MARKET"},
                "limit_price": {"type": "number"},
                "quantity_mode": {"type": "string", "enum": ["fixed", "percent"], "default": "fixed"},
                "quantity_value": {"type": "number", "exclusiveMinimum": 0},
                "time_in_force": {"type": "string", "enum": ["DAY", "GTC"], "default": "GTC"},
                "linked_trigger_id": {"type": "string", "description": "Optional sibling OCO trigger ID"},
                "ai_reason": {"type": "string"},
                "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                "dry_run": {"type": "boolean", "default": False},
            },
            "required": ["symbol", "operator", "threshold", "side", "quantity_value", "ai_reason"],
            "additionalProperties": False,
        },
    },
    {
        "name": "cancel_my_order",
        "description": "Cancel an open order created by this Agent API Key (requires trade:execute).",
        "inputSchema": {
            "type": "object",
            "properties": {"order_id": {"type": "string"}},
            "required": ["order_id"],
            "additionalProperties": False,
        },
    },
]

# Signature: (method, path, params_or_json, extra_headers) -> (status_code, json_body)
HttpCallFn = Callable[
    [str, str, Optional[Dict[str, Any]], Optional[Dict[str, str]]],
    tuple[int, Any],
]


class AiMcpDispatcher:
    """Routes MCP JSON-RPC requests onto REST API calls."""

    def __init__(self, http_call: HttpCallFn):
        self._call = http_call

    def handle_jsonrpc(self, msg: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        if not isinstance(msg, dict):
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32600, "message": "Invalid Request: expected JSON object"},
            }
        has_id = "id" in msg and msg.get("id") is not None
        req_id = msg.get("id")
        method = msg.get("method", "")
        params = msg.get("params") if msg.get("params") is not None else {}

        # Notifications have no id and expect no response per JSON-RPC 2.0
        if not has_id or (isinstance(method, str) and method.startswith("notifications/")):
            return None

        if not isinstance(params, dict):
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "Invalid params: expected JSON object"},
            }

        try:
            if method == "initialize":
                result: Dict[str, Any] = {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "schwab-trader-mcp", "version": "1.0.0"},
                }
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {"tools": MCP_TOOLS}
            elif method == "tools/call":
                tool_name = str(params.get("name") or "")
                arguments = params.get("arguments")
                if arguments is None:
                    arguments = {}
                if not isinstance(arguments, dict):
                    return {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32602, "message": "Invalid params: arguments must be a JSON object"},
                    }
                result = self._dispatch_tool(tool_name, arguments)
            else:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32603, "message": str(exc)},
            }

    def _dispatch_tool(self, name: str, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            status_code: int
            body: Any
            if name == "get_markets":
                status_code, body = self._call("GET", "/api/markets", None, None)
            elif name == "get_market_context":
                sym = str(args["symbol"])
                query = {"symbol": sym}
                if args.get("market"):
                    query["market"] = args["market"]
                status_code, body = self._call("GET", "/api/market/model-context", query, None)
            elif name == "get_orderbook_depth":
                query = {"symbol": str(args["symbol"])}
                if args.get("market"):
                    query["market"] = args["market"]
                status_code, body = self._call("GET", "/api/market/depth", query, None)
            elif name == "get_portfolio":
                status_code, body = self._call("GET", "/api/portfolio", None, None)
            elif name == "list_orders":
                status_code, body = self._call("GET", "/api/orders", None, None)
            elif name == "list_triggers":
                status_code, body = self._call("GET", "/api/triggers", None, None)
            elif name == "propose_or_place_order":
                payload = dict(args)
                dry_run = bool(payload.pop("dry_run", False))
                if not payload.get("client_order_id"):
                    payload["client_order_id"] = f"mcp-{uuid.uuid4().hex[:12]}"
                hdrs = {"X-Dry-Run": "true"} if dry_run else None
                status_code, body = self._call("POST", "/api/orders", payload, hdrs)
            elif name == "propose_or_place_trigger":
                payload = dict(args)
                dry_run = bool(payload.pop("dry_run", False))
                hdrs = {"X-Dry-Run": "true"} if dry_run else None
                status_code, body = self._call("POST", "/api/triggers", payload, hdrs)
            elif name == "cancel_my_order":
                order_id = str(args["order_id"]).strip()
                if not order_id or "/" in order_id or "\\" in order_id or ".." in order_id:
                    return {
                        "isError": True,
                        "content": [{"type": "text", "text": "Invalid order_id"}],
                    }
                encoded = urllib.parse.quote(order_id, safe="")
                status_code, body = self._call("DELETE", f"/api/orders/{encoded}", None, None)
            else:
                return {
                    "isError": True,
                    "content": [{"type": "text", "text": f"Unknown tool: {name}"}],
                }

            is_err = status_code >= 400
            rendered = json.dumps({"http_status": status_code, "data": body}, ensure_ascii=False)
            return {
                "isError": is_err,
                "content": [{"type": "text", "text": rendered}],
            }
        except (KeyError, ValueError, TypeError, httpx.HTTPError) as exc:
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Tool execution error: {exc}"}],
            }


def make_httpx_caller(base_url: str, ai_key: str, timeout: float = 15.0) -> HttpCallFn:
    base = base_url.rstrip("/")
    client = httpx.Client(
        base_url=base,
        timeout=timeout,
        headers={"X-AI-Key": ai_key, "Content-Type": "application/json"},
    )

    def _call(
        method: str,
        path: str,
        data: Optional[Dict[str, Any]],
        extra_headers: Optional[Dict[str, str]],
    ) -> tuple[int, Any]:
        if method == "GET":
            resp = client.get(path, params=data or None, headers=extra_headers)
        elif method == "DELETE":
            resp = client.delete(path, headers=extra_headers)
        else:
            resp = client.request(method, path, json=data or {}, headers=extra_headers)
        try:
            body = resp.json()
        except Exception:
            body = resp.text
        return resp.status_code, body

    setattr(_call, "close", client.close)
    return _call


def main() -> None:
    parser = argparse.ArgumentParser(description="Schwab Trader Hub MCP Stdio Server")
    parser.add_argument(
        "--base-url",
        default=os.getenv("SCHWAB_TRADER_URL", "http://127.0.0.1:8000"),
        help="Base URL of the schwab-trader backend",
    )
    parser.add_argument(
        "--ai-key",
        default=os.getenv("SCHWAB_AI_KEY", ""),
        help="Scoped Agent API Key (stk_agent_...)",
    )
    args = parser.parse_args()
    if not args.ai_key:
        print("Error: SCHWAB_AI_KEY or --ai-key is required", file=sys.stderr)
        sys.exit(2)

    caller = make_httpx_caller(args.base_url, args.ai_key)
    dispatcher = AiMcpDispatcher(caller)
    try:
        for line in sys.stdin:
            raw = line.strip()
            if not raw:
                continue
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError as exc:
                err_resp = {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                }
                sys.stdout.write(json.dumps(err_resp) + "\n")
                sys.stdout.flush()
                continue
            resp = dispatcher.handle_jsonrpc(msg)
            if resp is not None:
                sys.stdout.write(json.dumps(resp) + "\n")
                sys.stdout.flush()
    finally:
        close_fn = getattr(caller, "close", None)
        if callable(close_fn):
            close_fn()


if __name__ == "__main__":
    main()
