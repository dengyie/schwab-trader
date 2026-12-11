"""
REST API Routes for Market Data, Portfolio State, Order Execution, and AI Model Context.

Every market-data and order endpoint accepts symbols from any supported market
(US / HK / JP / CN); canonicalisation and rule enforcement live in
``app.core.markets`` so the HTTP layer stays thin.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import inspect
import threading
import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, field_validator

from app.models.trading import (
    OrderSide, OrderType, Order, Position, Portfolio, Quote, Bar
)
from app.engine.base_broker import BaseBroker
from app.engine.market_indices import get_crypto_leaders, get_global_indices
from app.adapters.model_exporter import ModelFeatureExporter
from app.adapters.yahoo_adapter import YahooFinanceAdapter
from app.core.auth import require_auth
from app.core.config import settings
from app.core.markets import (
    MARKETS,
    freshness_updates,
    market_clock,
    market_of,
    market_payload,
    resolve_symbol,
    within_day_range,
)
from app.core.timeframes import TIMEFRAME_SECONDS, TIMEFRAME_SPAN_DAYS, TIMEFRAME_TTLS

# Outer bound on the feed probes behind /api/health. Each feed already caps
# itself (MultiMarketFeed.HEALTH_PROBE_TIMEOUT); this covers a feed that
# ignores its own budget, and stays under the deploy gate's curl timeout.
HEALTH_BUDGET = 2.0
# /api/health is unauthenticated (the deploy gate probes it without a token).
# Upstream error text is operationally useful there but is a free-form string;
# cap it so a future verbose exception cannot leak internal detail verbatim.
HEALTH_ERROR_CLIP = 120


def _quote_is_stale(quote: Any, market_def: Any) -> bool:
    """Compute staleness identically for cold and cached ticker rows.

    Explicit ``is_stale=True`` wins; otherwise evaluate live freshness against
    the print's timestamp so undecorated quotes cannot emit ``False`` on cold
    build and flip to ``True`` on the cached overlay 5ms later during open
    market hours (breaking ETag 304).
    """
    if quote is None:
        return False
    if getattr(quote, "is_stale", None) is True:
        return True
    ts = getattr(quote, "timestamp", None)
    if ts is None:
        return False
    return bool(freshness_updates(ts, market_def).get("is_stale"))


def _tickers_response(
    response: Response, market: str, rows: List[Dict[str, Any]], if_none_match: Optional[str]
) -> Any:
    """ETag over the rendered rows; a 304 only when the body truly matches.

    The hash is over the response itself because the cached path overlays live
    quotes per request - a timestamp-based validator would promise "unchanged"
    while prices moved.
    """
    body = json.dumps(rows, sort_keys=True, separators=(",", ":"), default=str)
    etag = f'W/"tickers-{market}-{hashlib.sha1(body.encode()).hexdigest()[:16]}"'
    headers = {
        "ETag": etag,
        # Revalidate every poll: prices tick while a session is open, so the
        # browser must ask each time and let the ETag decide.
        "Cache-Control": "private, no-cache",
    }
    if _etag_matches(if_none_match, etag):
        return Response(status_code=304, headers=headers)
    response.headers.update(headers)
    return rows


def _clip_error(value: Any) -> Any:
    if isinstance(value, str) and len(value) > HEALTH_ERROR_CLIP:
        return value[: HEALTH_ERROR_CLIP - 3] + "..."
    return value


class OrderRequest(BaseModel):
    symbol: str
    side: OrderSide
    order_type: OrderType
    quantity: float
    price: Optional[float] = None
    stop_price: Optional[float] = None
    # Optional hint for bare numeric codes (e.g. "0700" + market "HK").
    market: Optional[str] = None
    # Client-generated UUID (frontend PaperOrder.clientOrderId). A retry of a
    # request the backend actually accepted must not place a second live
    # order: the same key answers the original order. Optional so older
    # clients (and tests) keep working without it.
    client_order_id: Optional[str] = None
    # Trailing-stop callback distance (mirror to the venue's native trailing
    # order); brokers without one ignore it.
    trail_value: Optional[float] = None
    trail_type: Optional[str] = None
    # 'day' | 'gtc'. Venue-resting conditionals (stops/TPs/OCO legs) ride
    # 'gtc' from the client — the backend's 'day' default expired a
    # protective stop at the session close (2026-11-16 review P1).
    time_in_force: Optional[str] = None

    @field_validator("time_in_force")
    @classmethod
    def normalize_tif(cls, v):
        if v is None:
            return v
        v_upper = str(v).upper()
        if v_upper not in ("DAY", "GTC"):
            raise ValueError("time_in_force must be 'day' or 'gtc'")
        return v_upper

    @field_validator("side", mode="before")
    @classmethod
    def normalize_side(cls, v):
        if isinstance(v, str):
            return v.upper()
        return v

    @field_validator("order_type", mode="before")
    @classmethod
    def normalize_order_type(cls, v):
        if isinstance(v, str):
            v_upper = v.upper()
            # TRAILING_STOP contains "STOP" — check it FIRST, or a trailing
            # order would be mis-booked as a plain stop.
            if "TRAILING" in v_upper:
                return OrderType.TRAILING_STOP
            if "STOP" in v_upper:
                return OrderType.STOP
            if "LIMIT" in v_upper:
                return OrderType.LIMIT
            return OrderType.MARKET
        return v


class ResetRequest(BaseModel):
    initial_capital: float = 100000.0


class TriggerCreateRequest(BaseModel):
    id: Optional[str] = None
    symbol: str
    market: Optional[str] = None
    trigger_type: str = "conditional"
    price_source: str = "last"
    operator: str
    threshold: float
    side: OrderSide
    order_type: OrderType = OrderType.MARKET
    limit_price: Optional[float] = None
    quantity_mode: str = "fixed"
    quantity_value: float
    time_in_force: Optional[str] = "GTC"
    linked_trigger_id: Optional[str] = None

    @field_validator("side", mode="before")
    @classmethod
    def normalize_side(cls, v):
        return v.upper() if isinstance(v, str) else v

    @field_validator("order_type", mode="before")
    @classmethod
    def normalize_order_type(cls, v):
        if isinstance(v, str):
            u = v.upper()
            if "LIMIT" in u:
                return OrderType.LIMIT
            return OrderType.MARKET
        return v


class TriggerStatusUpdateRequest(BaseModel):
    status: str


def _normalize_symbol(symbol: str, market: Optional[str] = None) -> str:
    ref = resolve_symbol(symbol, market)
    if ref is None:
        raise HTTPException(status_code=400, detail=f"Invalid symbol: {symbol!r}")
    return ref.symbol


def _normalize_timeframe(timeframe: str) -> str:
    tf = (timeframe or "").strip().lower()
    if tf not in TIMEFRAME_SECONDS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported timeframe {timeframe!r}; supported: {sorted(TIMEFRAME_SECONDS)}",
        )
    return tf


def _normalize_before(before: Optional[int], timeframe: str) -> Optional[int]:
    """Validate the historical-segment cursor against the timeframe's span.

    Daily and coarser buckets are fetched whole (see TIMEFRAME_SPAN_DAYS), so
    a cursor there is a client bug and is rejected outright instead of being
    silently served a truncated window.
    """
    if before is None:
        return None
    if before <= 0:
        raise HTTPException(status_code=400, detail=f"Invalid before cursor: {before!r}")
    if TIMEFRAME_SPAN_DAYS.get(timeframe) is None:
        raise HTTPException(
            status_code=400,
            detail=f"Timeframe {timeframe!r} is served whole; paging is not offered",
        )
    return int(before)


def _normalize_market(code: Optional[str]) -> str:
    market = MARKETS.get(code or "US")
    if market is None:
        raise HTTPException(status_code=400, detail=f"Unknown market: {code!r}")
    return market.code


def _etag_matches(if_none_match: Optional[str], etag: str) -> bool:
    """Whether a conditional request can be answered with 304.

    ``If-None-Match`` is a comma-separated list that may use weak validators
    (``W/"..."``); RFC 9110 says to compare the opaque tag, ignoring the
    weakness marker, so ``W/"x"`` and ``"x"`` match.
    """
    if not if_none_match:
        return False
    def opaque(value: str) -> str:
        value = value.strip()
        if value.startswith("W/"):
            value = value[2:]
        return value.strip('"')

    candidate = opaque(etag)
    return any(
        part.strip() == "*" or opaque(part) == candidate
        for part in if_none_match.split(",")
    )


# Day-range guard lives in app.core.markets so the REST rows and the position
# marks cannot drift apart.


def _pick_day_price(
    quote: Any,
    daily: Dict[str, float],
    bars: List[Any],
    low: Optional[float],
    high: Optional[float],
) -> Optional[float]:
    """Latest price for a watchlist row, ignoring quotes outside the day range.

    Alpaca's IEX quote for a thin moment can be a lone stale bid, which would
    otherwise render a price (and a day change) that contradicts the session
    range. Preference order is live quote -> snapshot's last trade -> last bar.
    """
    candidates: List[float] = []
    if quote is not None and getattr(quote, "last", 0) > 0:
        candidates.append(float(quote.last))
    if daily.get("last"):
        candidates.append(float(daily["last"]))
    if bars:
        candidates.append(float(bars[-1].close))
    if not candidates:
        return None
    for candidate in candidates:
        if within_day_range(candidate, low, high):
            return candidate
    return None


def _position_payload(pos: Position, fx_rates: Dict[str, float]) -> Dict[str, Any]:
    rate = fx_rates.get(pos.currency, 1.0)
    return {
        "symbol": pos.symbol,
        "market": pos.market,
        "currency": pos.currency,
        "quantity": pos.quantity,
        "avg_cost": pos.avg_cost,
        "current_price": pos.current_price,
        # Native-currency figures: what the position is worth on its own venue.
        "market_value": pos.market_value,
        "unrealized_pnl": pos.unrealized_pnl,
        "unrealized_pnl_pct": pos.unrealized_pnl_pct,
        "realized_pnl": pos.realized_pnl,
        # Base-currency (USD) figures used for account totals.
        "market_value_usd": pos.market_value_usd(rate),
        "unrealized_pnl_usd": pos.unrealized_pnl_usd(rate),
        "realized_pnl_usd": pos.realized_pnl_usd,
        "cost_basis_usd": pos.cost_basis_usd,
        "bought_on": pos.bought_on,
    }


def create_api_router(broker: BaseBroker, feed: Any, trigger_service: Any = None) -> APIRouter:
    actual_feed = feed

    router = APIRouter(prefix="/api")

    _tickers_cache: Dict[str, tuple[float, List[Dict[str, Any]]]] = {}
    _tickers_lock = threading.Lock()
    _tickers_ttl = 5.0

    # client_order_id -> first accepted response payload (idempotent retry
    # support for POST /orders). OrderedDict is not needed: pop order only
    # matters for eviction, and dict preserves insertion order.
    # _in_flight holds per-key submission locks: two concurrent submissions
    # with the same key must not both reach the venue — the second waits for
    # the first and replays its answer (2026-11-20 review P2).
    _client_orders: Dict[str, Dict[str, Any]] = {}
    _in_flight: Dict[str, threading.Lock] = {}
    _client_order_lock = threading.Lock()
    _CLIENT_ORDER_MAP_MAX = 1000

    def _acquire_in_flight(client_id: str) -> tuple[threading.Lock, bool]:
        """Grab the per-key submission lock. Returns (lock, is_leader)."""
        with _client_order_lock:
            lock = _in_flight.get(client_id)
            if lock is None:
                lock = threading.Lock()
                _in_flight[client_id] = lock
                lock.acquire()  # leader takes it immediately
                return lock, True
        # Follower: block until the leader finishes, then release what is now
        # ours (the leader only ever releases its own reference).
        lock.acquire()
        return lock, False

    def _release_in_flight(client_id: str, lock: threading.Lock) -> None:
        lock.release()
        # Drop the table entry only if this exact lock is still registered —
        # the next submission replaces the map slot with a fresh lock, so a
        # stale entry must never block a later retry.
        with _client_order_lock:
            if _in_flight.get(client_id) is lock:
                _in_flight.pop(client_id, None)

    def _fx_rates() -> Dict[str, float]:
        getter = getattr(broker, "get_fx_rates", None)
        if callable(getter):
            try:
                return getter()
            except Exception:
                pass
        return {"USD": 1.0}

    @router.get("/health")
    async def health_check():
        # Async on purpose: the deploy health gate must be answered by the
        # event loop, never queued behind threadpool work, so a busy feed
        # cannot turn a liveness probe into a timeout.
        payload: Dict[str, Any] = {
            "status": "ok",
            "service": "schwab-trader-hub",
            "market_data_provider": settings.market_data_provider,
            "broker_provider": settings.broker_provider,
            "markets": MARKETS.codes(),
        }
        # Liveness stays "ok": the process serves REST and the deploy gate must
        # not flap on it. A rejected upstream stream is reported next to it,
        # because that failure is otherwise invisible (no ticks looks the same
        # as a quiet market).
        feeds = getattr(actual_feed, "health", None)
        if callable(feeds):
            try:
                feed_health = feeds()
                if inspect.isawaitable(feed_health):
                    # The feed probes upstream state; a hung probe must not
                    # hang liveness longer than its own budget.
                    feed_health = await asyncio.wait_for(feed_health, timeout=HEALTH_BUDGET)
            except Exception as exc:
                feed_health = {"error": str(exc)}
            if isinstance(feed_health, dict):
                if "error" in feed_health:
                    feed_health["error"] = _clip_error(feed_health["error"])
                for entry in feed_health.values():
                    if isinstance(entry, dict):
                        if "last_error" in entry:
                            entry["last_error"] = _clip_error(entry["last_error"])
                        if "error" in entry:
                            entry["error"] = _clip_error(entry["error"])
            payload["feeds"] = feed_health
            if isinstance(feed_health, dict) and any(
                isinstance(entry, dict) and entry.get("quota_exceeded")
                for entry in feed_health.values()
            ):
                payload["degraded"] = ["market_stream_quota_exceeded"]
        return payload

    @router.get("/auth/verify", dependencies=[Depends(require_auth)])
    def verify_token():
        """Token validity check used by the frontend login gate (401 if invalid)."""
        return {"ok": True}

    @router.post("/auth/login", dependencies=[Depends(require_auth)])
    def auth_login(response: Response):
        """Exchange a valid credential for an HttpOnly session cookie.

        require_auth already validated the ADMIN_TOKEN (header) or an
        existing session — this endpoint mints the browser's session so the
        admin token can leave localStorage entirely. The cookie is
        HttpOnly (unreadable by any script), Secure on https, SameSite=Strict.
        """
        from app.core.auth import SESSION_COOKIE, SESSION_TTL_SECONDS, create_session
        token, expires_at = create_session()
        response.set_cookie(
            key=SESSION_COOKIE,
            value=token,
            httponly=True,
            secure=settings.cookie_secure,
            samesite="strict",
            max_age=int(SESSION_TTL_SECONDS),
            path="/",
        )
        return {"ok": True, "expires_at": expires_at.isoformat()}

    @router.delete("/auth/session")
    def auth_session_delete(request: Request, response: Response):
        """Revoke the caller's session (logout). Unauthenticated by design:
        revoking YOUR OWN cookie is always safe, and a stale cookie must not
        block a logout."""
        from app.core.auth import SESSION_COOKIE, revoke_session
        token = request.cookies.get(SESSION_COOKIE)
        if token:
            revoke_session(token)
        response.delete_cookie(key=SESSION_COOKIE, path="/")
        return {"ok": True}

    # Market catalog ------------------------------------------------------
    @router.get("/markets", dependencies=[Depends(require_auth)])
    def list_markets() -> Dict[str, Any]:
        """Every supported market with its rules and current session state."""
        return {
            "base_currency": "USD",
            "fx_rates": _fx_rates(),
            "markets": [
                {**market_payload(market), "clock": market_clock(market)}
                for market in MARKETS.all()
            ],
        }

    @router.get("/market/symbol-lookup", dependencies=[Depends(require_auth)])
    def lookup_symbol(symbol: str, market: Optional[str] = None) -> Dict[str, Any]:
        """Probe ANY ticker shape, not just the curated catalog.

        The watchlist search box only filters the fixed catalog, so a valid
        but unlisted code (BRK-B, 9984.T, 002415.SZ typed bare as 002415)
        looked like a miss. This resolves the input through the same
        ``resolve_symbol`` rules the trading endpoints use, then asks Yahoo's
        chart meta whether the code actually answers — no price is invented,
        an unknown symbol stays a 404.
        """
        ref = resolve_symbol(symbol, market)
        if ref is None:
            raise HTTPException(status_code=400, detail=f"Invalid symbol: {symbol!r}")
        if ref.market.code == "CRYPTO":
            live_q = actual_feed.get_latest_quote(ref.symbol)
            if live_q and live_q.last > 0:
                return {
                    "symbol": ref.symbol,
                    "market": ref.market.code,
                    "currency": live_q.currency or ref.market.currency,
                    "exchange": "Coinbase Exchange" if live_q.source == "coinbase" else ref.market.exchange,
                    "price": live_q.last,
                    "previous_close": live_q.prev_close or live_q.last,
                    "timezone": ref.market.timezone,
                }
        meta = YahooFinanceAdapter.fetch_meta(ref.symbol)
        if not meta:
            raise HTTPException(status_code=404, detail=f"No data for {ref.symbol}")
        return {
            "symbol": ref.symbol,
            "market": ref.market.code,
            "currency": meta.get("currency") or ref.market.currency,
            "exchange": meta.get("exchangeName") or ref.market.exchange,
            "price": meta.get("regularMarketPrice"),
            "previous_close": meta.get("chartPreviousClose") or meta.get("previousClose"),
            "timezone": meta.get("timezone") or ref.market.timezone,
        }

    # Market Data Endpoints ----------------------------------------------
    @router.get("/market/bars", dependencies=[Depends(require_auth)])
    def get_bars(
        response: Response,
        symbol: str = "SPY",
        timeframe: str = "15m",
        market: Optional[str] = None,
        before: Optional[int] = None,
        if_none_match: Optional[str] = Header(None),
    ) -> Any:
        # The feed serves whatever it has and refreshes in the background, so
        # this is fast even when the data is older than its TTL; the headers
        # tell the client how fresh it actually is.
        # Never fabricate candles: an empty list tells the client data is unavailable.
        sym = _normalize_symbol(symbol, market)
        tf = _normalize_timeframe(timeframe)
        cursor = _normalize_before(before, tf)

        if cursor is not None:
            # Historical segment: immutable data strictly older than the
            # cursor. Never refreshed on the hot path; failure == empty.
            bars, fetched_at, has_more = actual_feed.get_historical_segment(sym, timeframe=tf, before=cursor)
            if not bars and not has_more and not fetched_at:
                # ``fetched_at == 0.0`` means the feed had nothing at all for
                # this key: an upstream failure, a cooldown window, or an
                # in-flight single-flight the waiter did not land. This is a
                # *temporary* nothing — never cache it: CF pins 200s for
                # s-maxage=7d, so a cached empty answer would block the
                # segment for a week (measured 2026-11-14: the walker's
                # 429 cooldown raced a prefill page and the edge cached the
                # empty for the rest of the day). A 503 keeps the edge
                # uncertain, and CF retries through to the origin.
                return Response(
                    status_code=503,
                    headers={"Cache-Control": "no-store", "Retry-After": "10"},
                )
            records = ModelFeatureExporter.to_records(bars or [])
            etag = f'W/"{sym}-{tf}-h{cursor}-{int(fetched_at)}"'
            # History does not age: browsers keep the segment for a day and
            # the CDN edge for a week; the ETag still turns a revalidation
            # into a 304. Fresh-window headers below are untouched.
            # Cache-contract caveats:
            # - ``public``/``s-maxage`` invites a shared cache to store these
            #   responses even though the route sits behind require_auth.
            #   Verified safe in production (2026-11-11): the payload is
            #   user-identical public market data and the CF cache rule matches
            #   only GET /api/market/bars?...before=... — a URL-keyed request
            #   whose authorization header is NOT part of CF's cache key, so
            #   a cached segment can never cross users (there is nothing
            #   per-user in it). Fresh-window responses stay ``private`` and
            #   cache as DYNAMIC. If this endpoint ever gains a per-user
            #   dimension, drop ``public`` first.
            # - ``X-Bars-Oldest`` is an ops/debug contract: the frontend drives
            #   paging off ``X-Bars-Has-More`` and does not read this header.
            response.headers["ETag"] = etag
            response.headers["X-Bars-Has-More"] = "1" if has_more else "0"
            response.headers["X-Bars-Oldest"] = str(bars[0].time if bars else 0)
            response.headers["Cache-Control"] = (
                "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400"
            )
            if _etag_matches(if_none_match, etag):
                return Response(status_code=304, headers=dict(response.headers))
            return records

        if hasattr(actual_feed, "get_bars_with_meta"):
            bars, fetched_at = actual_feed.get_bars_with_meta(sym, timeframe=tf)
        elif hasattr(actual_feed, "get_bars"):
            bars, fetched_at = actual_feed.get_bars(sym, timeframe=tf), 0.0
        else:
            bars, fetched_at = actual_feed.get_historical_bars(sym), 0.0
        records = ModelFeatureExporter.to_records(bars or [])

        if not fetched_at:
            # Nothing cached behind this response (or a feed that does not
            # track fetch times): the client must ask again next time.
            response.headers["X-Cache"] = "MISS"
            response.headers["Cache-Control"] = "no-store"
            return records

        ttl = TIMEFRAME_TTLS.get(tf, 60.0)
        age = max(0.0, time.time() - fetched_at)
        remaining = max(0, int(ttl - age))
        # Weak validator: two renders of the same fetch are equivalent, and the
        # client only needs to know whether the data changed.
        etag = f'W/"{sym}-{tf}-{int(fetched_at)}"'
        headers = {
            "ETag": etag,
            "Age": str(int(age)),
            "X-Cache": "HIT" if age < ttl else "STALE",
            # ``public`` on purpose (2026-11-12): the fresh window is the
            # same user-identical public market data the segments serve,
            # and the auth header is not part of CF's cache key — so the
            # edge may share it across users for ``max-age``. The live
            # deltas arrive over the websocket stream; the REST response
            # is just the seed. Measured: every fresh-window poll used to
            # traverse CF→origin (~600ms RTT for an Asia client); at the
            # edge it is a HIT. ``remaining`` counts from the fetch, so a
            # stale entry is served with max-age≈0 and the edge simply
            # revalidates each poll while the background refresh runs.
            "Cache-Control": f"public, max-age={remaining}",
        }
        if _etag_matches(if_none_match, etag):
            return Response(status_code=304, headers=headers)
        response.headers.update(headers)
        return records

    @router.get("/market/tickers", dependencies=[Depends(require_auth)])
    def get_tickers(
        response: Response,
        market: str = "US",
        if_none_match: Optional[str] = Header(None),
    ) -> Any:
        """Catalog quotes for one market, with a short shared cache.

        The ETag hashes the rendered rows, not the cache timestamp: the cached
        path overlays live quotes per request, so only a genuinely identical
        body earns a 304. ``Cache-Control: no-cache`` keeps every poll
        revalidating instead of trusting a stale copy.
        """
        code = _normalize_market(market)
        market_def = MARKETS.require(code)

        with _tickers_lock:
            cached = _tickers_cache.get(code)
        if cached and (time.time() - cached[0] < _tickers_ttl):
            fresh: List[Dict[str, Any]] = []
            for item in cached[1]:
                sym = item["symbol"]
                q = actual_feed.get_latest_quote(sym)
                if q and q.last > 0:
                    if market_def.is_24_7 or within_day_range(q.last, item.get("low24h"), item.get("high24h")):
                        current_p = q.last
                    else:
                        current_p = item["price"]
                else:
                    current_p = item["price"]
                prev = item.get("openPrice") or current_p
                copy_item = dict(item)
                copy_item["price"] = current_p
                if market_def.is_24_7 and current_p > 0:
                    if copy_item.get("high24h"):
                        copy_item["high24h"] = max(copy_item["high24h"], current_p)
                    if copy_item.get("low24h"):
                        copy_item["low24h"] = min(copy_item["low24h"], current_p)
                copy_item["priceChange"] = round(current_p - prev, 6)
                copy_item["priceChangePercent"] = round(
                    ((current_p - prev) / prev * 100.0) if prev else 0.0, 2
                )
                # The row's timestamp is the print's own time, never "now":
                # rewriting it to the request time is what made an hours-old
                # close look freshly updated.
                copy_item["lastUpdated"] = (
                    int(q.timestamp.timestamp() * 1000)
                    if q is not None
                    else int(item.get("lastUpdated") or 0)
                )
                copy_item["isStale"] = (
                    _quote_is_stale(q, market_def)
                    if q is not None
                    else bool(item.get("isStale"))
                )
                fresh.append(copy_item)
            return _tickers_response(response, code, fresh, if_none_match)

        feed_symbols = getattr(actual_feed, "symbols", None) or []
        symbols = list(market_def.catalog)
        for sym in feed_symbols:
            if market_of(sym).code == code and sym not in symbols:
                symbols.append(sym)

        tickers: List[Dict[str, Any]] = []
        now_ts = int(time.time() * 1000)

        # One batched warm-up for the whole market, not one call per row.
        # It must be the catalog *as this request enumerates it*: the tickers
        # for a market read their daily context from ``daily_stats``, and a
        # symbol that is not warmed keeps ``get_daily_stats`` empty.
        warmer = getattr(actual_feed, "ensure_daily_stats", None)
        if callable(warmer):
            try:
                warmer(code, symbols)
            except Exception:
                pass

        for sym in symbols:
            quote = actual_feed.get_latest_quote(sym)
            daily = actual_feed.get_daily_stats(sym)
            bars = getattr(actual_feed, "historical_bars", {}).get(sym) or []

            high = (
                daily.get("day_high")
                or (quote.day_high if quote and quote.day_high else None)
                or (max([b.high for b in bars]) if bars else None)
            )
            low = (
                daily.get("day_low")
                or (quote.day_low if quote and quote.day_low else None)
                or (min([b.low for b in bars]) if bars else None)
            )

            if market_def.is_24_7 and quote is not None and quote.last > 0:
                last_price = float(quote.last)
            else:
                last_price = _pick_day_price(quote, daily, bars, low, high)
            if last_price is None:
                # No trustworthy price: omit instead of inventing one.
                continue
            high = max(high, last_price) if (high and market_def.is_24_7) else (high or last_price)
            low = min(low, last_price) if (low and market_def.is_24_7) else (low or last_price)
            # Day change is measured against the previous close, which is what
            # a watchlist row is expected to show.
            open_price = (
                (quote.prev_close if (quote and quote.prev_close) else None)
                or daily.get("prev_close")
                or daily.get("day_open")
                or (bars[0].open if bars else last_price)
            )
            volume = (
                (daily.get("volume") if daily.get("volume") else 0)
                or (quote.volume if quote else 0)
                or (sum([b.volume for b in bars]) if bars else 0.0)
            )
            price_change = last_price - open_price
            pct_change = (price_change / open_price * 100.0) if open_price else 0.0

            tickers.append({
                "symbol": sym,
                "market": code,
                "currency": quote.currency if quote else market_def.currency,
                "price": last_price,
                "priceChange": round(price_change, 6),
                "priceChangePercent": round(pct_change, 2),
                "high24h": high,
                "low24h": low,
                "volume24h": volume,
                "quoteVolume24h": round(volume * last_price, 2),
                "openPrice": open_price,
                "trades24h": len(bars),
                "lastUpdated": (
                    int(quote.timestamp.timestamp() * 1000)
                    if quote is not None
                    else (int(bars[-1].time * 1000) if bars else now_ts)
                ),
                "isStale": _quote_is_stale(quote, market_def),
            })

        with _tickers_lock:
            _tickers_cache[code] = (time.time(), tickers)
        return _tickers_response(response, code, tickers, if_none_match)

    @router.get("/market/indices", dependencies=[Depends(require_auth)])
    def get_indices(
        response: Response,
        if_none_match: Optional[str] = Header(None),
    ) -> Any:
        """Broad-market indices & session clocks across US / HK / JP / CN / CRYPTO."""
        payload = get_global_indices(actual_feed)
        body = json.dumps(
            {
                "indices": payload["indices"],
                "crypto_macro": payload.get("crypto_macro"),
                "sessions": {k: (v.get("session"), v.get("is_open")) for k, v in (payload.get("clocks") or {}).items()},
            },
            sort_keys=True,
            separators=(",", ":"),
            default=str,
        )
        etag = f'W/"indices-{hashlib.sha1(body.encode()).hexdigest()[:16]}"'
        headers = {
            "ETag": etag,
            "Cache-Control": "private, max-age=30",
        }
        if _etag_matches(if_none_match, etag):
            return Response(status_code=304, headers=headers)
        response.headers.update(headers)
        return payload

    @router.get("/market/crypto/leaders", dependencies=[Depends(require_auth)])
    def get_crypto_market_leaders(
        response: Response,
        if_none_match: Optional[str] = Header(None),
    ) -> Any:
        """Top tradable cryptocurrencies by market cap + 7d sparklines & macro."""
        payload = get_crypto_leaders()
        body = json.dumps(
            {"leaders": payload["leaders"], "macro": payload.get("macro")},
            sort_keys=True,
            separators=(",", ":"),
            default=str,
        )
        etag = f'W/"crypto-leaders-{hashlib.sha1(body.encode()).hexdigest()[:16]}"'
        headers = {
            "ETag": etag,
            "Cache-Control": "private, max-age=60",
        }
        if _etag_matches(if_none_match, etag):
            return Response(status_code=304, headers=headers)
        response.headers.update(headers)
        return payload

    @router.get("/market/depth", dependencies=[Depends(require_auth)])
    def get_order_book_depth(symbol: str = "BTC-USD", market: Optional[str] = None) -> Dict[str, Any]:
        """L2 bid/ask depth ladder when the symbol's feed publishes a book."""
        sym = _normalize_symbol(symbol, market)
        getter = getattr(actual_feed, "get_order_book", None)
        depth = getter(sym) if callable(getter) else None
        if depth:
            return depth
        return {"symbol": sym, "bids": [], "asks": [], "ts": 0}

    @router.get("/market/trades", dependencies=[Depends(require_auth)])
    def get_market_trades(symbol: str = "BTC-USD", market: Optional[str] = None) -> List[Dict[str, Any]]:
        """Recent real prints from the symbol's execution tape."""
        sym = _normalize_symbol(symbol, market)
        getter = getattr(actual_feed, "get_recent_trades", None)
        trades = getter(sym) if callable(getter) else []
        return [t.model_dump(mode="json") for t in (trades or [])]

    @router.get("/market/quote", dependencies=[Depends(require_auth)])
    def get_quote(symbol: str = "SPY", market: Optional[str] = None) -> Dict[str, Any]:
        sym = _normalize_symbol(symbol, market)
        quote = actual_feed.get_latest_quote(sym)
        if not quote:
            raise HTTPException(status_code=404, detail=f"Quote not available for {sym}")
        return quote.model_dump(mode="json")

    @router.get("/market/clock", dependencies=[Depends(require_auth)])
    def get_market_clock(
        market: Optional[str] = None, symbol: Optional[str] = None
    ) -> Dict[str, Any]:
        """Trading-session clock so the UI can tell 'market closed' from 'feed broken'."""
        code = market
        if symbol and not code:
            ref = resolve_symbol(symbol)
            code = ref.market.code if ref else None
        clock = broker.get_market_clock(_normalize_market(code))
        if clock is None:
            raise HTTPException(status_code=503, detail="Broker clock unavailable")
        return clock

    @router.get("/market/model-context", dependencies=[Depends(require_auth)])
    def get_model_context(symbol: str = "SPY", market: Optional[str] = None) -> Dict[str, Any]:
        """Provides AI/Quant model ready market summary and technical indicators."""
        sym = _normalize_symbol(symbol, market)
        quote = actual_feed.get_latest_quote(sym)
        bars = actual_feed.get_historical_bars(sym)
        position = broker.get_position(sym)
        return ModelFeatureExporter.format_agent_market_context(sym, quote, bars, position)

    # Portfolio & Orders Endpoints ---------------------------------------
    @router.get("/portfolio", dependencies=[Depends(require_auth)])
    def get_portfolio() -> Dict[str, Any]:
        try:
            p = broker.get_portfolio()
        except Exception as exc:
            # Never fabricate an account balance when the broker is unreachable.
            raise HTTPException(status_code=503, detail=f"Broker unavailable: {exc}")
        fx_rates = p.fx_rates or {"USD": 1.0}
        return {
            "base_currency": "USD",
            "cash": p.cash,
            "initial_capital": p.initial_capital,
            "market_value": p.market_value,
            "total_equity": p.total_equity,
            "buying_power": p.buying_power,
            "realized_pnl": p.realized_pnl,
            "unrealized_pnl": p.unrealized_pnl,
            "total_pnl": p.total_pnl,
            "total_pnl_pct": p.total_pnl_pct,
            "fx_rates": fx_rates,
            "positions": {
                sym: _position_payload(pos, fx_rates)
                for sym, pos in p.positions.items()
                if pos.quantity > 1e-8
            },
        }

    @router.post("/portfolio/reset", dependencies=[Depends(require_auth)])
    def reset_portfolio(req: ResetRequest):
        try:
            broker.reset(req.initial_capital)
        except RuntimeError as exc:
            # Venue wipe failed — broker.reset left the local book intact;
            # surface the failure instead of a false 200 "reset" (2026-11-23
            # second review P3-3).
            raise HTTPException(status_code=502, detail=f"Reset failed: {exc}")
        if trigger_service is not None:
            try:
                trigger_service.clear_all()
            except Exception:
                pass
        return {
            "status": "reset",
            "initial_capital": req.initial_capital,
            "base_currency": "USD",
        }

    @router.get("/portfolio/history", dependencies=[Depends(require_auth)])
    def get_portfolio_history(period: str = "1M", timeframe: str = "1D") -> Dict[str, Any]:
        # None means "no history at the venue" (fresh account, or Alpaca down
        # and nothing cached): the client shows its empty state, never zeros.
        history = broker.get_equity_history(period=period, timeframe=timeframe)
        if not history:
            raise HTTPException(status_code=404, detail="equity history unavailable")
        return {"base_currency": "USD", **history}

    @router.get("/orders", dependencies=[Depends(require_auth)])
    def list_orders() -> List[Dict[str, Any]]:
        orders = broker.get_orders()
        # Echo the idempotency key back per row (reverse of the POST map):
        # the client's reconcile matches a locally-pending order whose POST
        # response was lost to the broker row only through this field.
        with _client_order_lock:
            by_order_id = {
                entry.get("order_id"): client_id
                for client_id, entry in _client_orders.items()
            }
        rows: List[Dict[str, Any]] = []
        for ord in orders:
            row = ord.model_dump(mode="json")
            client_id = by_order_id.get(row.get("order_id"))
            if client_id:
                row["client_order_id"] = client_id
            rows.append(row)
        return rows

    @router.post("/orders", dependencies=[Depends(require_auth)])
    def submit_order(req: OrderRequest) -> Dict[str, Any]:
        sym = _normalize_symbol(req.symbol, req.market)
        # Idempotency: a lost response (timeout, proxy drop) invites a retry
        # that would otherwise place a second live order. The first accepted
        # submission under a client_order_id is remembered and replayed; the
        # map is bounded (LRU) and process-local — a restart clears it, and
        # the client reconciles against /api/orders for anything older.
        if req.client_order_id:
            # Fast path: the submission already completed under this key.
            with _client_order_lock:
                replay = _client_orders.get(req.client_order_id)
            if replay is not None:
                # Prefer the order's *current* state — the stored snapshot was
                # taken at submission and the order may have filled since.
                try:
                    fresh = broker.get_order(replay.get("order_id") or "")
                    if fresh is not None:
                        payload = fresh.model_dump(mode="json")
                        payload["client_order_id"] = req.client_order_id
                        return payload
                except Exception:
                    pass
                return dict(replay, client_order_id=req.client_order_id)

        # Slow path: a real submission. A concurrent duplicate with the same
        # key blocks here until the leader finishes and then re-reads the map
        # (which now holds the leader's answer) instead of double-submitting.
        flight_lock, is_leader = None, True
        if req.client_order_id:
            flight_lock, is_leader = _acquire_in_flight(req.client_order_id)
            if not is_leader:
                with _client_order_lock:
                    replay = _client_orders.get(req.client_order_id)
                if replay is not None:
                    try:
                        fresh = broker.get_order(replay.get("order_id") or "")
                        if fresh is not None:
                            payload = fresh.model_dump(mode="json")
                            payload["client_order_id"] = req.client_order_id
                            return payload
                    except Exception:
                        pass
                    return dict(replay, client_order_id=req.client_order_id)
                # Leader crashed before recording (e.g. process kill mid-call):
                # fall through as the de-facto leader so the retry still lands.
        try:
            # Sync latest quote before submitting
            quote = actual_feed.get_latest_quote(sym)
            if quote:
                broker.on_quote(quote)

            order = broker.submit_order(
                symbol=sym,
                side=req.side,
                order_type=req.order_type,
                quantity=req.quantity,
                price=req.price,
                stop_price=req.stop_price,
                trail_value=req.trail_value,
                trail_type=req.trail_type,
                time_in_force=req.time_in_force,
            )
            payload = order.model_dump(mode="json")
            if req.client_order_id:
                payload["client_order_id"] = req.client_order_id
                with _client_order_lock:
                    # Store a copy without the echoed field: the reverse map
                    # in list_orders derives it from the key, and a shared
                    # reference would double-count on mutation.
                    _client_orders[req.client_order_id] = dict(payload)
                    _client_orders[req.client_order_id].pop("client_order_id", None)
                    while len(_client_orders) > _CLIENT_ORDER_MAP_MAX:
                        _client_orders.pop(next(iter(_client_orders)))
            return payload
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        finally:
            # Release on EVERY exit path: an unexpected exception escaping
            # with the lock held left the per-key entry registered forever,
            # and every retry with the same client_order_id blocked a threadpool
            # worker for good (2026-11-23 review P3 hardening).
            if flight_lock is not None:
                _release_in_flight(req.client_order_id, flight_lock)

    @router.delete("/orders/{order_id}", dependencies=[Depends(require_auth)])
    def cancel_order(order_id: str) -> Dict[str, Any]:
        try:
            order = broker.cancel_order(order_id)
        except ValueError as e:
            # The venue refused (or the cancel request could not be sent):
            # the order may still be live, so this must reach the user as an
            # error, never as a silent success.
            raise HTTPException(status_code=400, detail=str(e))
        if not order:
            raise HTTPException(status_code=404, detail="Order not found")
        return order.model_dump(mode="json")

    # Server-Side Persistent Triggers Endpoints --------------------------
    @router.get("/triggers", dependencies=[Depends(require_auth)])
    def list_triggers() -> List[Dict[str, Any]]:
        if trigger_service is None:
            return []
        return [t.model_dump(mode="json") for t in trigger_service.list_triggers()]

    @router.post("/triggers", dependencies=[Depends(require_auth)])
    def create_trigger(req: TriggerCreateRequest) -> Dict[str, Any]:
        if trigger_service is None:
            raise HTTPException(status_code=503, detail="Trigger service unavailable")
        sym = _normalize_symbol(req.symbol, req.market)
        try:
            trg = trigger_service.create_trigger(
                trigger_id=req.id,
                symbol=sym,
                trigger_type=req.trigger_type,
                price_source=req.price_source.lower() if req.price_source else "last",
                operator=req.operator.lower(),
                threshold=req.threshold,
                side=req.side,
                order_type=req.order_type,
                limit_price=req.limit_price,
                quantity_mode=req.quantity_mode.lower(),
                quantity_value=req.quantity_value,
                time_in_force=req.time_in_force or "GTC",
                linked_trigger_id=req.linked_trigger_id,
            )
            if market_of(sym).code != "US" and hasattr(actual_feed, "activate"):
                actual_feed.activate(sym)
            return trg.model_dump(mode="json")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @router.patch("/triggers/{trigger_id}", dependencies=[Depends(require_auth)])
    def update_trigger_status(trigger_id: str, req: TriggerStatusUpdateRequest) -> Dict[str, Any]:
        if trigger_service is None:
            raise HTTPException(status_code=503, detail="Trigger service unavailable")
        try:
            trg = trigger_service.update_status(trigger_id, req.status.lower())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if trg is None:
            raise HTTPException(status_code=404, detail="Trigger not found")
        return trg.model_dump(mode="json")

    @router.delete("/triggers/{trigger_id}", dependencies=[Depends(require_auth)])
    def delete_trigger(trigger_id: str) -> Dict[str, Any]:
        if trigger_service is None:
            raise HTTPException(status_code=503, detail="Trigger service unavailable")
        trg = trigger_service.delete_trigger(trigger_id)
        if trg is None:
            raise HTTPException(status_code=404, detail="Trigger not found")
        return trg.model_dump(mode="json")

    return router
