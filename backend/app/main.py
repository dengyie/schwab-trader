"""
FastAPI Main Application Entrypoint for Schwab & Alpaca Trader Hub.
"""
from __future__ import annotations
import asyncio
import json
import logging
import os
from contextlib import asynccontextmanager
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

import re
from app.core.config import settings
from app.core.auth import token_matches
from app.core.ai_auth import AiKeyStore, is_agent_key_token
from app.core.markets import MARKETS, resolve_symbol
from app.models.trading import (
    Quote, Bar, Trade, Order, OrderStatus
)
from app.engine.portfolio_ledger import PortfolioLedger
from app.engine.matching_engine import VirtualMatchingEngine
from app.engine.state_store import JsonStateStore, resolve_state_dir
from app.engine.market_feed import MarketFeedService
from app.adapters.yahoo_adapter import YahooFinanceAdapter
from app.engine.alpaca_market_feed import AlpacaMarketFeedService
from app.engine.alpaca_broker import AlpacaPaperBroker
from app.engine.base_broker import BaseBroker
from app.engine.fx_service import FxService
from app.engine.yahoo_feed import YahooQuoteFeed
from app.engine.crypto_feed import CryptoFeedService
from app.engine.multi_market_feed import MultiMarketFeed
from app.engine.market_router import MarketRouterBroker
from app.engine.trigger_service import TriggerService
from app.engine.ai_audit import AiAuditStore
from app.engine.ai_guard import AiRiskGuard
from app.api.websocket_manager import WebSocketManager
from app.api.routes import create_api_router

LOG_FORMAT = "%(levelname)s [%(name)s] %(message)s"


class _RedactWsQueryFilter(logging.Filter):
    """Strip sensitive query strings (``?token=...``) from WebSocket & HTTP access logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        if not record.args or not isinstance(record.args, tuple):
            return True
        args = record.args
        # uvicorn WebSocket line: ("%s - WebSocket %s", client, path) -> args[1]
        # uvicorn HTTP access line: ('%s - "%s %s HTTP/%s" %d', client, method, path, ver, code) -> args[2]
        idx = -1
        if "WebSocket" in str(record.msg) and len(args) >= 2 and isinstance(args[1], str):
            idx = 1
        elif len(args) >= 3 and isinstance(args[2], str) and "token=" in args[2]:
            idx = 2
        if idx >= 0:
            path = args[idx]
            clean = path.split("?", 1)[0]
            if clean != path:
                record.args = args[:idx] + (clean,) + args[idx + 1 :]
        return True


_AGENT_KEY_SECRET_RE = re.compile(r"stk_agent_[0-9a-fA-F]+\.[A-Za-z0-9_-]+")


class _RedactAgentKeyFilter(logging.Filter):
    """Mask raw scoped Agent API keys across handlers, args (tuple/dict), and exc_text."""

    @staticmethod
    def _scrub(val: object) -> object:
        if isinstance(val, str):
            return _AGENT_KEY_SECRET_RE.sub("stk_agent_[REDACTED]", val)
        s = str(val)
        if "stk_agent_" in s:
            return _AGENT_KEY_SECRET_RE.sub("stk_agent_[REDACTED]", s)
        return val

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str) and "stk_agent_" in record.msg:
            record.msg = _AGENT_KEY_SECRET_RE.sub("stk_agent_[REDACTED]", record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                cleaned = [self._scrub(a) for a in record.args]
                record.args = tuple(cleaned)
            elif isinstance(record.args, dict):
                record.args = {k: self._scrub(v) for k, v in record.args.items()}
        if record.exc_info and not record.exc_text:
            try:
                record.exc_text = logging.Formatter().formatException(record.exc_info)
            except Exception:
                record.exc_text = None
        if record.exc_text and "stk_agent_" in record.exc_text:
            record.exc_text = _AGENT_KEY_SECRET_RE.sub("stk_agent_[REDACTED]", record.exc_text)
        return True


def _install_log_filters() -> None:
    """Attach redaction filters to all active handlers so child loggers cannot bypass."""
    for log_name in ("", "uvicorn", "uvicorn.error", "uvicorn.access"):
        lg = logging.getLogger(log_name)
        for h in lg.handlers:
            if not any(isinstance(f, _RedactAgentKeyFilter) for f in h.filters):
                h.addFilter(_RedactAgentKeyFilter())
            if log_name in ("uvicorn.error", "uvicorn.access") and not any(
                isinstance(f, _RedactWsQueryFilter) for f in h.filters
            ):
                h.addFilter(_RedactWsQueryFilter())
        if not any(isinstance(f, _RedactAgentKeyFilter) for f in lg.filters):
            lg.addFilter(_RedactAgentKeyFilter())


_install_log_filters()


def _configure_logging() -> None:
    """Make app loggers reach journald and ensure handler redaction filters stay mounted."""
    level = os.getenv("LOG_LEVEL", "INFO").upper()
    root = logging.getLogger()
    if not root.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter(LOG_FORMAT))
        root.addHandler(handler)
    root.setLevel(level)

    uvicorn_error = logging.getLogger("uvicorn.error")
    if not any(isinstance(f, _RedactWsQueryFilter) for f in uvicorn_error.filters):
        uvicorn_error.addFilter(_RedactWsQueryFilter())
    uvicorn_access = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, _RedactWsQueryFilter) for f in uvicorn_access.filters):
        uvicorn_access.addFilter(_RedactWsQueryFilter())
    _install_log_filters()


_configure_logging()

# Where process state lives across restarts. Resolved first because the market
# feed persists its bar cache here too (a deploy should not start cold).
state_dir = (
    resolve_state_dir(settings.state_dir) if settings.state_persist_enabled else None
)
market_cache_dir = os.path.join(state_dir, "market_cache") if state_dir else None

# Session cookies (2026-11-16): persisted so a deploy does not force a
# re-login. STATE_DIR=off (tests) keeps sessions in memory only.
from app.core import auth as _auth
from app.engine.state_store import JsonStateStore as _JsonSessionStore
_auth.init_session_store(
    _JsonSessionStore(state_dir, filename="auth_sessions.json") if state_dir else None
)

# 1. Market Data Provider Factory
if settings.market_data_provider == "alpaca":
    if not settings.alpaca_api_key or not settings.alpaca_api_secret:
        raise RuntimeError(
            "ALPACA_API_KEY and ALPACA_API_SECRET must be set via environment."
        )
    us_feed = AlpacaMarketFeedService(
        initial_symbols=settings.default_symbols,
        api_key=settings.alpaca_api_key,
        api_secret=settings.alpaca_api_secret,
        stream_url=settings.alpaca_data_stream_url,
        data_base_url=settings.alpaca_data_base_url,
        feed=settings.alpaca_feed,
        cache_dir=market_cache_dir,
    )
else:
    us_feed = MarketFeedService(initial_symbols=settings.default_symbols)

# Non-US venues (HK / JP / CN) are served by Yahoo; the US stream is untouched.
# Both feeds share the market cache directory: a chart's candles are the same
# historical data whichever venue answered, and both should survive a deploy.
fx = FxService(enabled=settings.fx_enabled)
intl_feed = YahooQuoteFeed(
    symbols=[],
    enabled=settings.intl_market_data_enabled,
    cache_dir=market_cache_dir,
)
crypto_feed = CryptoFeedService(
    symbols=list(MARKETS.require("CRYPTO").catalog),
    enabled=settings.intl_market_data_enabled,
    cache_dir=market_cache_dir,
)
feed = MultiMarketFeed(us_feed, intl_feed, crypto_feed=crypto_feed)

# 2. Broker / Execution Provider Factory
ledger = PortfolioLedger(initial_capital=settings.initial_capital, fx=fx)
# The virtual book must outlive a deploy: US positions live at Alpaca, but
# HK / JP / CN are matched in-process and would otherwise be wiped on restart.
state_store = JsonStateStore(state_dir) if state_dir else None
if state_dir:
    logging.getLogger("app.main").info("Virtual book state directory: %s", state_dir)
virtual_engine = VirtualMatchingEngine(
    ledger=ledger,
    default_slippage_bps=settings.default_slippage_bps,
    default_commission_per_order=settings.default_commission,
    fx=fx,
    enforce_sessions_for=frozenset({"HK", "JP", "CN"}),
    state_store=state_store,
)

if settings.broker_provider == "alpaca_paper":
    if not settings.alpaca_api_key or not settings.alpaca_api_secret:
        raise RuntimeError(
            "ALPACA_API_KEY and ALPACA_API_SECRET must be set via environment."
        )
    us_broker: BaseBroker = AlpacaPaperBroker(
        api_key=settings.alpaca_api_key,
        api_secret=settings.alpaca_api_secret,
        base_url=settings.alpaca_paper_base_url
    )
else:
    us_broker = virtual_engine

# One account view across Alpaca (US) and the multi-market virtual engine.
broker: BaseBroker = MarketRouterBroker(us_broker, virtual_engine)

trigger_store = JsonStateStore(state_dir, filename="triggers.json") if state_dir else None
trigger_service = TriggerService(broker=broker, feed=feed, state_store=trigger_store)

ai_key_store = AiKeyStore(state_dir=state_dir)
_auth.init_ai_key_store(ai_key_store)
ai_audit_store = AiAuditStore(state_dir=state_dir)
ai_guard = AiRiskGuard(key_store=ai_key_store, audit_store=ai_audit_store, state_dir=state_dir)

ws_manager = WebSocketManager()


def _on_ai_control_event(event_type: str, data: dict) -> None:
    if not ws_manager.has_authenticated_clients():
        return
    _schedule_coro(
        ws_manager.broadcast_private(
            {"type": event_type, "data": data},
            owner_only=True,
        )
    )


ai_guard.set_event_listener(_on_ai_control_event)


def _trigger_pre_execute_guard(trg) -> str | None:
    try:
        portfolio = broker.get_portfolio()
    except Exception:
        return "Blocked at fire time: broker portfolio unavailable"
    try:
        open_orders = [
            o for o in broker.get_orders()
            if o.status in (OrderStatus.PENDING, OrderStatus.PARTIALLY_FILLED)
        ]
    except Exception:
        open_orders = []
    try:
        quote = feed.get_latest_quote(trg.symbol)
    except Exception:
        quote = None
    return ai_guard.check_trigger_execution(
        trg,
        portfolio=portfolio,
        quote=quote,
        fx_fn=fx.usd_per_unit,
        open_orders=open_orders,
        quote_fn=feed.get_latest_quote,
    )


trigger_service.set_pre_execute_guard(_trigger_pre_execute_guard)

# Chart prewarming is only useful while somebody is actually looking at a
# chart. Hand the feed a presence check instead of letting it re-parse the
# same multi-thousand-bar payloads for an empty server.
if hasattr(us_feed, "subscriber_probe"):
    us_feed.subscriber_probe = ws_manager.has_subscribers

logger = logging.getLogger("app.main")

# Used to schedule coroutines from worker threads (e.g. broker fill polling)
# back onto the main event loop in a thread-safe way.
_main_loop: asyncio.AbstractEventLoop | None = None


def _schedule_coro(coro) -> None:
    loop = _main_loop
    if loop is not None and loop.is_running():
        try:
            asyncio.run_coroutine_threadsafe(coro, loop)
            return
        except RuntimeError:
            pass
    # Prevent unawaited-coroutine RuntimeWarning during shutdown or sync unit tests.
    close = getattr(coro, "close", None)
    if callable(close):
        close()


def on_feed_quote(quote: Quote) -> None:
    # Feed quote into execution broker & mark-to-market, then evaluate server-side
    # persistent triggers (independent of open browser tabs).
    broker.on_quote(quote)
    trigger_service.on_quote(quote)
    if not ws_manager.has_subscribers():
        return
    decorated = feed.decorate_quote(quote) or quote
    _schedule_coro(ws_manager.broadcast_quote(decorated))


def on_feed_bar(symbol: str, bar: Bar) -> None:
    if not ws_manager.has_subscribers():
        return
    _schedule_coro(ws_manager.broadcast_bar(symbol, bar))


def on_feed_trade(trade: Trade) -> None:
    if not ws_manager.has_subscribers():
        return
    _schedule_coro(ws_manager.broadcast_trade(trade))


def on_feed_depth(symbol: str, depth: dict) -> None:
    if not ws_manager.has_subscribers():
        return
    _schedule_coro(ws_manager.broadcast_depth(symbol, depth))


async def _broadcast_order_filled(trade: Trade, order: Order) -> None:
    try:
        p = await asyncio.to_thread(broker.get_portfolio)
    except Exception as exc:
        logger.warning("Order filled but portfolio refresh failed: %s", exc)
        p = None
    payload = {
        "type": "ORDER_FILLED",
        "trade": trade.model_dump(mode="json"),
        "order": order.model_dump(mode="json"),
    }
    if p is not None:
        payload["portfolio"] = {
            "cash": p.cash,
            "total_equity": p.total_equity,
            "market_value": p.market_value,
            "unrealized_pnl": p.unrealized_pnl,
            "realized_pnl": p.realized_pnl,
        }
    # A failed refresh omits the snapshot instead of broadcasting zeros: the
    # client treats holdings as unknown, never as an emptied account (the REST
    # route answers 503 for the same reason). The client refetches on every
    # fill anyway, so the next snapshot it can read is the authoritative one.
    await ws_manager.broadcast_private(payload, owner_only=False)


async def _on_fill_async(trade: Trade, order: Order) -> None:
    try:
        p = await asyncio.to_thread(broker.get_portfolio)
        ai_guard.sync_daily_equity_baseline(p)
    except Exception:
        pass
    await _broadcast_order_filled(trade, order)


def on_order_fill(trade: Trade, order: Order) -> None:
    try:
        existing = ai_audit_store.get_order_attribution(order.order_id)
        fx_rate = fx.usd_per_unit(getattr(trade, "currency", None) or getattr(order, "currency", "USD"))
        notional_usd = float(trade.quantity) * float(trade.price) * fx_rate
        if existing is None:
            key_rec = ai_key_store.get_key(order.ai_key_id) if getattr(order, "ai_key_id", None) else None
            ai_audit_store.record_order_attribution(
                order_id=order.order_id,
                client_order_id=getattr(order, "client_order_id", None),
                source=getattr(order, "source", "human") or "human",
                ai_key_id=getattr(order, "ai_key_id", None),
                ai_key_name=key_rec.name if key_rec else None,
                proposal_id=getattr(order, "ai_proposal_id", None),
                ai_reason=getattr(order, "ai_reason", None),
                symbol=order.symbol,
                market=getattr(order, "market", "US"),
                side=order.side.value if hasattr(order.side, "value") else str(order.side),
                notional_usd=notional_usd,
            )
        pnl_delta = float(getattr(trade, "realized_pnl", 0.0) or 0.0)
        if pnl_delta != 0.0:
            ai_audit_store.add_realized_pnl_usd(order.order_id, pnl_delta * fx_rate)
    except Exception as exc:
        logger.debug("Order fill attribution failed for %s: %s", order.order_id, exc)
    _schedule_coro(_on_fill_async(trade, order))


def on_trigger_fired(trigger, order: Order | None) -> None:
    if order is not None and getattr(trigger, "source", "human") == "ai":
        try:
            key_id = getattr(trigger, "ai_key_id", None)
            key_rec = ai_key_store.get_key(key_id) if key_id else None
            fx_rate = fx.usd_per_unit(getattr(order, "currency", None) or getattr(trigger, "currency", "USD"))
            est_px = float(order.filled_avg_price or order.price or getattr(trigger, "limit_price", 0.0) or trigger.threshold or 0.0)
            est_usd = float(order.quantity) * est_px * fx_rate
            ai_audit_store.record_order_attribution(
                order_id=order.order_id,
                client_order_id=getattr(order, "client_order_id", None),
                source="ai",
                ai_key_id=key_id,
                ai_key_name=key_rec.name if key_rec else None,
                proposal_id=getattr(trigger, "ai_proposal_id", None),
                ai_reason=getattr(trigger, "ai_reason", None),
                symbol=order.symbol,
                market=getattr(order, "market", getattr(trigger, "market", "US")),
                side=order.side.value if hasattr(order.side, "value") else str(order.side),
                notional_usd=est_usd,
            )
            if key_id:
                ai_audit_store.increment_daily_usage(key_id, orders_delta=1, volume_usd_delta=est_usd)
                ai_audit_store.log_event(
                    actor_role="agent",
                    action="trigger.fire",
                    outcome="allowed",
                    ai_key_id=key_id,
                    key_prefix=key_rec.key_prefix if key_rec else None,
                    symbol=order.symbol,
                    market=getattr(order, "market", "US"),
                    notional_usd=est_usd,
                    reason_text=getattr(trigger, "ai_reason", None),
                    related_id=order.order_id,
                )
        except Exception as exc:
            logger.debug("Trigger fire attribution failed for %s: %s", getattr(trigger, "id", ""), exc)
    elif getattr(trigger, "source", "human") == "ai" and order is None:
        try:
            key_id = getattr(trigger, "ai_key_id", None)
            key_rec = ai_key_store.get_key(key_id) if key_id else None
            ai_audit_store.log_event(
                actor_role="agent",
                action="trigger.fire",
                outcome="blocked",
                ai_key_id=key_id,
                key_prefix=key_rec.key_prefix if key_rec else None,
                symbol=trigger.symbol,
                market=getattr(trigger, "market", "US"),
                block_code=(
                    "TRIGGER_FIRE_REJECTED"
                    if getattr(trigger, "status", None) == "failed"
                    else "TRIGGER_FIRE_BLOCKED"
                ),
                reason_text=getattr(trigger, "status_reason", None) or "Blocked at fire time",
                related_id=getattr(trigger, "id", None),
            )
        except Exception:
            pass
    if not ws_manager.has_authenticated_clients():
        return
    payload = {
        "type": "TRIGGER_FIRED",
        "data": trigger.model_dump(mode="json"),
        "order": order.model_dump(mode="json") if order is not None else None,
    }
    _schedule_coro(ws_manager.broadcast_private(payload, owner_only=False))


# Register callbacks
feed.subscribe_quote(on_feed_quote)
feed.subscribe_bar(on_feed_bar)
feed.subscribe_trade(on_feed_trade)
feed.subscribe_depth(on_feed_depth)
broker.register_fill_listener(on_order_fill)
trigger_service.register_fire_listener(on_trigger_fired)


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _main_loop
    _configure_logging()
    _main_loop = asyncio.get_running_loop()
    trim_stop = asyncio.Event()

    async def _malloc_trim_loop() -> None:
        """Return freed heap to the OS every 10 minutes.

        glibc's allocator holds freed Python-object pages inside thread
        arenas: after the deep-hist walk and prefill bursts, RSS stayed at
        its peak indefinitely (observed ~137MB where ~80MB was arena
        residue). malloc_trim releases those pages; on the 1GB e2 instance
        that headroom is the difference between comfortable and swap-thrash.
        ctypes on the running interpreter, libc only — safe from the event
        loop because the trim lock is held only by glibc.
        """
        import ctypes
        try:
            libc = ctypes.CDLL("libc.so.6")
        except OSError:
            return  # not glibc (macOS dev, musl): no trim, no loop
        while not trim_stop.is_set():
            try:
                await asyncio.to_thread(libc.malloc_trim, 0)
            except Exception:
                pass
            try:
                await asyncio.wait_for(trim_stop.wait(), timeout=600.0)
            except asyncio.TimeoutError:
                pass

    trim_task = asyncio.create_task(_malloc_trim_loop(), name="malloc-trim")

    async def _resting_order_activation_loop() -> None:
        """Keep the intl feed polling symbols with resting virtual orders.

        The Yahoo poller covers catalog symbols plus whatever a client is
        watching; a stop-limit resting in the virtual engine for a symbol
        traded via symbol-lookup would otherwise sit without quotes and
        never trigger (2026-11-16 review). Activation is monotonic on
        purpose: the set only grows by symbols the user actually traded,
        and deactivating here would fight the websocket lifecycle.
        """
        while True:
            try:
                await asyncio.sleep(60)
                active_needed = set(virtual_engine.resting_order_symbols()) | set(trigger_service.armed_symbols())
                for sym in active_needed:
                    feed.activate(sym)
            except asyncio.CancelledError:
                return
            except Exception:
                pass

    activation_task = asyncio.create_task(_resting_order_activation_loop(), name="resting-order-activation")
    # Startup: Launch market feed loop
    await feed.start()
    yield
    # Shutdown: Stop feed loop
    trim_stop.set()
    trim_task.cancel()
    activation_task.cancel()
    # A trim may be mid-to_thread; reap it so shutdown logs no "destroyed but
    # pending" noise. Bounded so a stuck trim never delays feed.stop().
    try:
        await asyncio.wait_for(asyncio.shield(trim_task), timeout=2.0)
    except (asyncio.CancelledError, asyncio.TimeoutError):
        pass
    await feed.stop()
    YahooFinanceAdapter.close_client()
    # Flush the virtual book's dirty state before the process ends: steady-state
    # persistence happens at operation boundaries (submit/cancel immediate,
    # on_quote coalesced per batch), and shutdown_flush() makes one final
    # backoff-bypassing attempt so the snapshot never misses tail changes.
    virtual_engine.shutdown_flush()
    ai_key_store.flush()
    ai_audit_store.checkpoint()


app = FastAPI(
    title=settings.app_name,
    version=settings.version,
    lifespan=lifespan
)

# CORS: exact origin allow-list (no wildcard + credentials combination).
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _spa_cache_headers(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path.startswith("/api/") or path == "/health":
        return response
    if path.startswith("/assets/") and response.status_code == 200:
        response.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
    elif path == "/version.json" or "text/html" in response.headers.get("content-type", "").lower():
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response

# Mount REST API
app.include_router(
    create_api_router(
        broker,
        feed,
        trigger_service=trigger_service,
        ai_key_store=ai_key_store,
        ai_audit=ai_audit_store,
        ai_guard=ai_guard,
        on_key_revoked=lambda kid: _schedule_coro(ws_manager.disconnect_key(kid)),
    )
)


WS_AUTH_TIMEOUT_SEC = 5.0


def _clean_symbol(value: object, market: object = None) -> str | None:
    """Only real ticker shapes may reach the feed or broker from a socket.

    Accepts every supported market: ``SPY``, ``0700.HK``, ``7203.T``,
    ``600519.SS``; ``market`` disambiguates a bare numeric code.
    """
    ref = resolve_symbol(value, market if isinstance(market, str) else None)
    return ref.symbol if ref else None


def _release_feed_symbols(symbols) -> None:
    """Deactivate feed subscriptions whose last WS watcher left.

    A tab close / network drop never sends UNSUBSCRIBE, so before the
    per-socket refcount (2026-11-23 review P1-4) every watched symbol leaked
    into the feeds forever and the 50-symbol dynamic cap was permanently
    exhausted within weeks. Symbols holding a resting virtual order keep
    their subscription: the resting-order activation loop owns that
    lifecycle and would re-activate them within 60s anyway.

    Wired as ws_manager.on_last_watcher_left below so EVERY leave path
    reaches the release — including _send_many's broadcast drop of dead or
    slow sockets, which never reaches this endpoint's exception handlers
    (2026-11-23 second review P1-2: that path decremented the refcount but
    never called feed.deactivate, re-exhausting the 50-symbol cap).
    """
    if not symbols:
        return
    resting = set(virtual_engine.resting_order_symbols()) | set(trigger_service.armed_symbols())
    for sym in symbols:
        if sym in resting:
            continue
        try:
            feed.deactivate(sym)
        except Exception as exc:
            logger.warning("Feed deactivate failed for %s: %s", sym, exc)


# Single source of truth for the feed release: disconnect()/unsubscribe()
# fire the hook internally, so neither the endpoint handlers below nor any
# future caller may run _release_feed_symbols themselves (double-release).
ws_manager.on_last_watcher_left = _release_feed_symbols


async def _send_portfolio_snapshot(websocket: WebSocket) -> None:
    """Send the initial snapshot; a broker hiccup must not tear the socket down."""
    try:
        p = await asyncio.to_thread(broker.get_portfolio)
        await websocket.send_json({
            "type": "PORTFOLIO_SNAPSHOT",
            "data": {
                "cash": p.cash,
                "total_equity": p.total_equity,
                "unrealized_pnl": p.unrealized_pnl,
                "realized_pnl": p.realized_pnl,
                "positions": {
                    sym: {
                        "symbol": pos.symbol,
                        "quantity": pos.quantity,
                        "avg_cost": pos.avg_cost,
                        "current_price": pos.current_price,
                        "unrealized_pnl": pos.unrealized_pnl,
                        "realized_pnl": pos.realized_pnl,
                        # Multi-market context: the position table formats
                        # native-currency amounts from these two fields.
                        "market": pos.market,
                        "currency": pos.currency,
                    }
                    for sym, pos in p.positions.items()
                    if pos.quantity > 1e-8
                }
            }
        })
    except Exception as exc:
        logger.warning("Initial portfolio snapshot unavailable: %s", exc)


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """Authenticate before streaming.

    A browser worker can only pass the token in the URL (it cannot set headers
    on a WebSocket), and that URL lands verbatim in the uvicorn access log.
    Clients therefore authenticate with a first ``{"action": "AUTH",
    "token": ...}`` frame; the legacy ``?token=`` query parameter is still
    honored so a tab running an older bundle keeps working across a deploy.
    Both paths use the same constant-time comparison.
    """
    try:
        await ws_manager.connect(websocket)
    except Exception:
        # accept() itself failed; nothing was registered, so nothing to clean up.
        return

    if not settings.admin_token:
        await ws_manager.close(websocket, code=4403, reason="Server auth not configured")
        return

    client_ip = _auth.client_ip_from_headers(
        websocket.headers, websocket.client.host if websocket.client else None
    )
    principal_role = "owner"
    principal_key_id: str | None = None
    can_portfolio = True

    async def _verify_ws_credential(tok: str | None) -> tuple[bool, int, str, str, str | None, bool]:
        if not tok:
            return False, 4401, "unauthorized", "owner", None, False
        bucket = "agent" if is_agent_key_token(tok) else "owner"
        if _auth.is_rate_limited(client_ip, bucket):
            return False, 4429, "Too many failed auth attempts", bucket, None, False
        if token_matches(tok):
            _auth._clear_auth_failures(client_ip, "owner")
            return True, 0, "", "owner", None, True
        if is_agent_key_token(tok):
            rec, err = await asyncio.to_thread(ai_key_store.verify_key, tok, client_ip)
            if rec is None:
                if err:
                    return False, 4403, err, "agent", None, False
                _auth._record_auth_failure(client_ip, "agent")
                return False, 4401, "unauthorized", "agent", None, False
            _auth._clear_auth_failures(client_ip, "agent")
            if "market:read" not in rec.scopes:
                return False, 4403, "Missing scope: market:read", "agent", rec.key_id, False
            return True, 0, "", "agent", rec.key_id, ("portfolio:read" in rec.scopes)
        _auth._record_auth_failure(client_ip, "owner")
        return False, 4401, "unauthorized", "owner", None, False

    query_token = websocket.query_params.get("token")
    authenticated = False
    if query_token:
        ok, code, reason, principal_role, principal_key_id, can_portfolio = await _verify_ws_credential(query_token)
        if not ok:
            logger.warning("WebSocket rejected: invalid query token (%s)", reason)
            await ws_manager.close(websocket, code=code, reason=reason)
            return
        authenticated = True

    # Credential source for the log line; the session cookie is the
    # browser's normal path (same-origin handshake carries it automatically,
    # 2026-11-16 token upgrade). Reject mismatched cross-origin CSWSH cookies.
    auth_via = "query" if authenticated else None
    ws_origin = websocket.headers.get("origin")
    if not authenticated and _auth.session_valid(websocket.cookies.get(_auth.SESSION_COOKIE)):
        if ws_origin and ws_origin not in settings.allowed_origins:
            logger.warning("WebSocket cookie rejected from disallowed Origin %s", ws_origin)
            await ws_manager.close(websocket, code=4403, reason="Forbidden origin")
            return
        authenticated = True
        auth_via = "cookie"

    if not authenticated:
        try:
            first = json.loads(
                await asyncio.wait_for(
                    websocket.receive_text(), timeout=WS_AUTH_TIMEOUT_SEC
                )
            )
        except Exception:
            first = None
        if not (isinstance(first, dict) and first.get("action") == "AUTH"):
            _auth._record_auth_failure(client_ip, "owner")
            logger.warning("WebSocket rejected: missing or invalid AUTH frame")
            await ws_manager.close(websocket, code=4401, reason="unauthorized")
            return
        ok, code, reason, principal_role, principal_key_id, can_portfolio = await _verify_ws_credential(first.get("token"))
        if not ok:
            logger.warning("WebSocket rejected: invalid AUTH credential (%s)", reason)
            await ws_manager.close(websocket, code=code, reason=reason)
            return
        auth_via = "frame"

    # Re-verify key status immediately before registering the socket so a revoke
    # during the async handshake window cannot attach a zombie subscription.
    if principal_role == "agent" and principal_key_id:
        live_key = ai_key_store.get_key(principal_key_id)
        if live_key is None or live_key.status != "active":
            await ws_manager.close(websocket, code=4403, reason="key revoked or inactive")
            return
    logger.info(
        "WebSocket connected (auth via %s, clients=%d)",
        auth_via,
        len(ws_manager.active_connections),
    )
    # Only now may this socket receive a single byte.
    ws_manager.mark_authenticated(
        websocket,
        role=principal_role,
        key_id=principal_key_id,
        can_portfolio=can_portfolio,
    )
    if can_portfolio:
        await _send_portfolio_snapshot(websocket)

    try:
        while True:
            text = await websocket.receive_text()
            try:
                msg = json.loads(text)
            except Exception:
                continue
            # Valid JSON is not necessarily an object; a bare list/string would
            # otherwise raise on msg.get() and leak the connection.
            if not isinstance(msg, dict):
                continue

            action = msg.get("action")
            if action == "AUTH":
                # Already authenticated to get here; a repeat frame (or a
                # handshake racing the snapshot) is an ack, not an error.
                await websocket.send_json({"type": "AUTH_OK"})
                continue

            if action == "SUBSCRIBE":
                sym = _clean_symbol(msg.get("symbol", "SPY"), msg.get("market"))
                if not sym:
                    await websocket.send_json({
                        "type": "SUBSCRIBE_ERROR", "error": "invalid symbol"
                    })
                    continue
                ws_manager.subscribe(websocket, sym)
                # Keep the polling feed awake for this specific symbol.
                feed.activate(sym)
                # Send immediate latest quote, L2 book & recent trades (off the event loop)
                q = await asyncio.to_thread(feed.get_latest_quote, sym)
                if q:
                    await websocket.send_json({"type": "QUOTE_UPDATE", "data": q.model_dump(mode="json")})
                depth = await asyncio.to_thread(feed.get_order_book, sym)
                if depth:
                    await websocket.send_json({"type": "DEPTH_UPDATE", "data": depth})
                recent = await asyncio.to_thread(feed.get_recent_trades, sym)
                for tr in reversed(recent[:20]):
                    await websocket.send_json({"type": "TRADE_UPDATE", "data": tr.model_dump(mode="json")})

            elif action == "UNSUBSCRIBE":
                sym = _clean_symbol(msg.get("symbol"), msg.get("market"))
                if sym:
                    # unsubscribe() fires the on_last_watcher_left hook for a
                    # true (last-watcher) return — the feed release must not
                    # be duplicated here.
                    ws_manager.unsubscribe(websocket, sym)

            elif action == "SUBMIT_ORDER":
                # Removed (2026-11-20 review P3): no frontend caller — the
                # worker only ever sends AUTH/SUBSCRIBE/UNSUBSCRIBE/PING, and
                # orders go through POST /api/orders. The socket path bypassed
                # every defense the REST route grew (client_order_id
                # idempotency, TIF plumb, pydantic validation), so a stray
                # client using it could place a day-TIF conditional that the
                # venue expires at the close. Fail loudly so a stale client
                # sees the reason instead of a silent no-op.
                await websocket.send_json({
                    "type": "ORDER_ERROR",
                    "error": "ORDER_SUBMIT over websocket is removed; use POST /api/orders",
                })

            elif action == "PING":
                # 2026-11-23 review P2-7: echo the client's ts so the worker
                # can sample PING/PONG RTT into its latency history.
                await websocket.send_json({"type": "PONG", "ts": msg.get("ts")})

    except WebSocketDisconnect:
        # disconnect() fires on_last_watcher_left internally.
        ws_manager.disconnect(websocket)
    except Exception as exc:
        # A malformed frame, a send error or a client that vanished must still
        # run cleanup; otherwise the connection leaks in active_connections.
        logger.warning("WebSocket session ended unexpectedly: %s", exc)
        ws_manager.disconnect(websocket)
        try:
            await websocket.close()
        except Exception:
            pass


# Mount Production Frontend SPA if dist folder exists
static_dir = os.getenv("STATIC_DIR", os.path.abspath(os.path.join(os.path.dirname(__file__), "../../frontend/dist")))


@app.get("/health")
async def health_probe():
    """Unprefixed liveness probe.

    Declared before the SPA mount on purpose: ``/health`` used to reach the
    catch-all 404 handler below, which answered with ``index.html`` and a 200.
    Any external monitor pointed at ``/health`` therefore reported "healthy"
    even while the process was failing every real request. This mirrors
    ``/api/health`` (the deploy gate's endpoint) so both probes agree.
    """
    return {
        "status": "ok",
        "service": "schwab-trader-hub",
        "market_data_provider": settings.market_data_provider,
        "broker_provider": settings.broker_provider,
        "markets": MARKETS.codes(),
    }


@app.get("/version.json")
async def version_manifest():
    """Serve the built SPA version manifest with strict no-cache headers."""
    version_path = os.path.join(static_dir, "version.json")
    if os.path.isfile(version_path):
        return FileResponse(
            version_path,
            media_type="application/json",
            headers={
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "Pragma": "no-cache",
                "Expires": "0",
            },
        )
    return JSONResponse(status_code=404, content={"detail": "Not Found"})


@app.exception_handler(404)
async def spa_404_fallback(request: Request, exc):
    index_path = os.path.join(static_dir, "index.html")
    path = request.url.path
    if (
        os.path.isfile(index_path)
        and not path.startswith("/api/")
        and not path.startswith("/assets/")
        and path != "/version.json"
    ):
        return FileResponse(
            index_path,
            headers={
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "Pragma": "no-cache",
                "Expires": "0",
            },
        )
    return JSONResponse(status_code=404, content={"detail": "Not Found"})


if os.path.isdir(static_dir):
    app.mount("/", StaticFiles(directory=static_dir, html=True), name="frontend")

