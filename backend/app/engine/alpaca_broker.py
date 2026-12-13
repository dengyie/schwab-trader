"""
Alpaca Paper Trading Broker implementation.
Routes orders to Alpaca Paper Trading REST API and syncs cloud portfolio state.
"""
from datetime import datetime, time as dtime
from typing import Dict, List, Optional, Callable
import threading
import time
import httpx
from zoneinfo import ZoneInfo
from app.models.trading import (
    Order, OrderSide, OrderType, OrderStatus, Trade, Quote, Position, Portfolio, utc_now
)
from app.adapters.alpaca_adapter import AlpacaDataAdapter
from app.engine.base_broker import BaseBroker
from app.core.config import settings
from app.core.markets import market_of, tick_decimals, tick_size_for


# A venue returns at most 500 orders per poll; keep the same window locally so
# cached_orders / fill trackers cannot grow with every order ever submitted.
MAX_CACHED_ORDERS = 500
TERMINAL_ORDER_STATUSES = frozenset(
    {OrderStatus.FILLED, OrderStatus.CANCELLED, OrderStatus.REJECTED}
)


class AlpacaPaperBroker(BaseBroker):
    """
    Broker implementation delegating execution and account bookkeeping
    directly to Alpaca Paper Trading REST endpoints.
    Includes in-memory TTL caching to avoid blocking HTTP event loops.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        api_secret: Optional[str] = None,
        base_url: Optional[str] = None
    ):
        self.api_key = api_key or settings.alpaca_api_key or ""
        self.api_secret = api_secret or settings.alpaca_api_secret or ""
        self.base_url = (base_url or settings.alpaca_paper_base_url).rstrip("/")
        self.headers = {
            "APCA-API-KEY-ID": self.api_key,
            "APCA-API-SECRET-KEY": self.api_secret,
            "Content-Type": "application/json"
        }
        self.client = httpx.Client(headers=self.headers, timeout=10.0)
        self.fill_listeners: List[Callable[[Trade, Order], None]] = []
        # Local quote cache for fast mark-to-market
        self.latest_quotes: Dict[str, Quote] = {}
        # Cached orders for tracking
        self.cached_orders: Dict[str, Order] = {}
        self.orders = self.cached_orders
        self.cached_portfolio: Optional[Portfolio] = None

        # One lock guards every piece of cached broker state. Callers run on
        # the feed thread (on_quote), FastAPI's sync threadpool (REST routes)
        # and asyncio.to_thread workers concurrently: without it, two
        # concurrent /api/orders requests could raise
        # "dictionary changed size during iteration" inside the cached_orders
        # copy, and a quote could mutate a position while get_portfolio
        # serialized it. The venue HTTP calls happen OUTSIDE the lock — only
        # the in-memory state is guarded. Same contract as the virtual
        # engine's _book_lock (see matching_engine.py).
        self._state_lock = threading.RLock()

        # TTL cache trackers (5-second freshness)
        self._portfolio_cached_at: float = 0.0
        self._portfolio_ttl: float = 5.0
        self._orders_cached_at: float = 0.0
        self._orders_ttl: float = 5.0
        # The clock is polled by every open terminal and changes only at
        # session boundaries, so it gets a longer window than the account.
        self._clock_cached: Optional[dict] = None
        self._clock_cached_at: float = 0.0
        self._clock_ttl: float = 15.0
        # Equity curve per (period, timeframe); venue writes it once per close.
        self._equity_history_cache: Dict[str, tuple] = {}
        # Account creation instant for padding detection (1h TTL).
        self._account_created_cache: Optional[datetime] = None
        self._account_created_at_cache_ts: float = 0.0

        # Fill detection state: last observed filled quantity per order
        self._last_order_status: Dict[str, OrderStatus] = {}
        self._last_filled_qty: Dict[str, float] = {}

    def _prune_cached_orders(self) -> None:
        """Bound the local venue cache and its fill-detection side tables.

        Caller must hold ``_state_lock``. The venue itself returns at most 500
        rows, but submitted/cancelled orders were added to the local dict
        forever; over a long-running account that made every TTL-hit copy and
        every restart-free status lookup walk an ever-growing book.

        Live orders are never evicted; terminal orders are trimmed
        oldest-first to stay inside the window. Side-table rows whose order
        no longer exists in the cache (venue-poll eviction from a previous
        prune) are dropped too — their only purpose is dedup against the
        cache, so an orphan row would only suppress a real fill broadcast
        if the order ever reappeared.
        """
        if len(self.cached_orders) <= MAX_CACHED_ORDERS:
            self._last_order_status = {
                oid: st for oid, st in self._last_order_status.items()
                if oid in self.cached_orders
            }
            self._last_filled_qty = {
                oid: qty for oid, qty in self._last_filled_qty.items()
                if oid in self.cached_orders
            }
            return
        terminal = sorted(
            (
                o for o in self.cached_orders.values()
                if o.status in TERMINAL_ORDER_STATUSES
            ),
            key=lambda o: (o.created_at, o.updated_at),
        )
        live = len(self.cached_orders) - len(terminal)
        # Keep every live order plus the newest terminal slice that fits.
        keep_terminal = max(MAX_CACHED_ORDERS - live, 0)
        victims = terminal[: max(len(terminal) - keep_terminal, 0)]
        for order in victims:
            self.cached_orders.pop(order.order_id, None)
        self._last_order_status = {
            oid: st for oid, st in self._last_order_status.items()
            if oid in self.cached_orders
        }
        self._last_filled_qty = {
            oid: qty for oid, qty in self._last_filled_qty.items()
            if oid in self.cached_orders
        }

    def register_fill_listener(self, listener: Callable[[Trade, Order], None]) -> None:
        self.fill_listeners.append(listener)

    def get_portfolio(self, force_refresh: bool = False) -> Portfolio:
        """Fetch remote account equity and open positions from Alpaca REST API with TTL cache."""
        now = time.time()
        with self._state_lock:
            if not force_refresh and self.cached_portfolio and (now - self._portfolio_cached_at < self._portfolio_ttl):
                # Update position mark-to-market prices from latest positive streaming quotes
                for sym, pos in self.cached_portfolio.positions.items():
                    q = self.latest_quotes.get(sym)
                    if q and q.last and q.last > 0:
                        pos.current_price = q.last
                return self.cached_portfolio.model_copy(deep=True)

        try:
            acc_resp = self.client.get(f"{self.base_url}/account")
            acc_resp.raise_for_status()
            account_data = acc_resp.json()

            pos_resp = self.client.get(f"{self.base_url}/positions")
            pos_resp.raise_for_status()
            positions_data = pos_resp.json()

            portfolio = AlpacaDataAdapter.parse_account_to_portfolio(account_data, positions_data)

            # Apply latest positive quotes if available for real-time unrealized PnL
            with self._state_lock:
                for sym, pos in portfolio.positions.items():
                    q = self.latest_quotes.get(sym)
                    if q and q.last and q.last > 0:
                        pos.current_price = q.last

                self.cached_portfolio = portfolio
                self._portfolio_cached_at = now
                return portfolio.model_copy(deep=True)
        except Exception as exc:
            # Serve the last known good snapshot if we have one...
            with self._state_lock:
                if self.cached_portfolio:
                    return self.cached_portfolio.model_copy(deep=True)
            # ...otherwise fail loudly: a fabricated $100k account must never be shown.
            raise RuntimeError(f"Alpaca account unavailable and no cached portfolio: {exc}")

    def get_position(self, symbol: str) -> Optional[Position]:
        p = self.get_portfolio()
        return p.positions.get(symbol.upper())

    def get_orders(self, force_refresh: bool = False) -> List[Order]:
        """Fetch all recent orders from Alpaca with TTL cache.

        Also detects newly filled quantity and fires fill listeners so the
        frontend receives ORDER_FILLED pushes in near-real-time instead of
        waiting for the 30s portfolio poll.
        """
        now = time.time()
        with self._state_lock:
            if not force_refresh and self.cached_orders and (now - self._orders_cached_at < self._orders_ttl):
                return [o.model_copy(deep=True) for o in self.cached_orders.values()]

        try:
            resp = self.client.get(f"{self.base_url}/orders", params={"status": "all", "limit": 500})
            # 500 is the venue maximum: at 50, the 60s-window client reconcile
            # treated every older fill as nonexistent and DELETEd the local
            # rows — history vanished past 50 orders (2026-11-23 review).
            resp.raise_for_status()
            orders_data = resp.json()
            domain_orders = [AlpacaDataAdapter.parse_order_to_domain(o) for o in orders_data]
            with self._state_lock:
                for o in domain_orders:
                    self._detect_fill(o)
                    self.cached_orders[o.order_id] = o
                self._prune_cached_orders()
                self._orders_cached_at = now
            # Same copy contract as the TTL-hit and error paths: callers may
            # hold the list across an await, so it must not alias the cache.
            return [o.model_copy(deep=True) for o in domain_orders]
        except Exception:
            # The fetch failed: serve the last known list. Copy under the
            # lock; a second failure here surfaces as a real 500 instead of
            # crashing inside an exception handler.
            with self._state_lock:
                return [o.model_copy(deep=True) for o in self.cached_orders.values()]

    def _detect_fill(self, order: Order) -> None:
        """Emit a fill event for newly filled quantity since the last poll.

        Caller must hold ``_state_lock`` (it mutates the tracking dicts).
        """
        was_known = order.order_id in self._last_order_status
        prev_filled = self._last_filled_qty.get(order.order_id, 0.0)
        newly = round(order.filled_quantity - prev_filled, 8)

        self._last_order_status[order.order_id] = order.status
        self._last_filled_qty[order.order_id] = order.filled_quantity

        if not was_known or newly <= 0 or order.filled_avg_price <= 0:
            return
        trade = Trade(
            trade_id=f"{order.order_id}-{order.filled_quantity}",
            order_id=order.order_id,
            symbol=order.symbol,
            side=order.side,
            price=order.filled_avg_price,
            quantity=newly,
        )
        for listener in list(self.fill_listeners):
            try:
                listener(trade, order)
            except Exception:
                pass

    def get_order(self, order_id: str) -> Optional[Order]:
        try:
            resp = self.client.get(f"{self.base_url}/orders/{order_id}")
            if resp.status_code == 200:
                ord_obj = AlpacaDataAdapter.parse_order_to_domain(resp.json())
                with self._state_lock:
                    self.cached_orders[ord_obj.order_id] = ord_obj
                    self._prune_cached_orders()
                return ord_obj.model_copy(deep=True)
        except Exception:
            pass
        with self._state_lock:
            cached = self.cached_orders.get(order_id)
            return cached.model_copy(deep=True) if cached else None

    def submit_order(
        self,
        symbol: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: float,
        price: Optional[float] = None,
        stop_price: Optional[float] = None,
        trail_value: Optional[float] = None,
        trail_type: Optional[str] = None,
        time_in_force: Optional[str] = None,
    ) -> Order:
        if quantity <= 0:
            raise ValueError("Order quantity must be positive")
        qty_wire = int(round(quantity)) if abs(quantity - round(quantity)) <= 1e-9 else quantity

        tif = (time_in_force or "day").upper()
        # Same legal set as the request layer (DAY/GTC — routes.py validator).
        # EXT was unreachable through any caller; advertising it here invited
        # drift (2026-11-20 review P3).
        if tif not in ("DAY", "GTC"):
            # Defense in depth: the request layer validates this too, but a
            # garbage TIF must never reach the venue from any caller.
            raise ValueError("time_in_force must be one of DAY/GTC")
        # Alpaca's API takes the lowercase spelling; the uppercase form is
        # internal (the domain enum) — 'GTC' verbatim is rejected by the
        # venue as "invalid time_in_force" (caught live, 2026-11-16).
        tif_wire = tif.lower()

        payload = {
            "symbol": symbol.upper(),
            "qty": str(qty_wire),
            "side": "buy" if side == OrderSide.BUY else "sell",
            "type": order_type.value.lower(),
            # Venue-resting conditionals arrive with 'gtc' from the client
            # (a 'day' stop expired at the session close — 2026-11-16
            # review P1). Anything else keeps the historical day default.
            "time_in_force": tif_wire,
        }
        mkt = market_of(symbol)
        if order_type == OrderType.LIMIT:
            if price is None:
                raise ValueError("Limit order requires price")
            px_dec = max(2, tick_decimals(tick_size_for(mkt, float(price))))
            payload["limit_price"] = str(round(price, px_dec))
        elif order_type == OrderType.STOP:
            if stop_price is None:
                raise ValueError("Stop order requires stop_price")
            spx_dec = max(2, tick_decimals(tick_size_for(mkt, float(stop_price))))
            payload["stop_price"] = str(round(stop_price, spx_dec))
            if price is not None:
                # A STOP carrying a limit price is the venue's native
                # stop-limit: trigger at stop_price, protect at limit_price.
                # The generic enum collapses stop_limit into STOP, so the
                # price field is what distinguishes the two here.
                payload["type"] = "stop_limit"
                lpx_dec = max(2, tick_decimals(tick_size_for(mkt, float(price))))
                payload["limit_price"] = str(round(price, lpx_dec))
        elif order_type == OrderType.TRAILING_STOP:
            payload["type"] = "trailing_stop"
            if trail_value is None or trail_value <= 0:
                raise ValueError("Trailing stop requires a trail distance")
            if (trail_type or "percent") == "percent":
                payload["trail_percent"] = str(round(trail_value, 4))
            else:
                payload["trail_price"] = str(round(trail_value, 2))

        try:
            resp = self.client.post(f"{self.base_url}/orders", json=payload)
            resp.raise_for_status()
            order = AlpacaDataAdapter.parse_order_to_domain(resp.json())
            with self._state_lock:
                self.cached_orders[order.order_id] = order
                # Prime fill tracking; any filled quantity reported later is a new fill.
                self._last_order_status[order.order_id] = order.status
                self._last_filled_qty[order.order_id] = 0
                self._prune_cached_orders()
                # Invalidate caches to reflect new trade immediately
                self._portfolio_cached_at = 0.0
                self._orders_cached_at = 0.0
            return order
        except httpx.HTTPStatusError as e:
            try:
                err_detail = e.response.json().get("message", e.response.text)
            except Exception:
                err_detail = str(e)
            raise ValueError(f"Alpaca Order Submission Failed: {err_detail}")
        except Exception as e:
            raise ValueError(f"Alpaca Order Submission Error: {str(e)}")

    def cancel_order(self, order_id: str) -> Optional[Order]:
        """Cancel at the venue; a failed cancel must be visible, never silent.

        The old version swallowed every exception and returned the cached
        order — the route answered 200 while the order could still fill at
        the venue, the exact opposite of what "cancel" promised. Failures now
        raise ValueError (the routes layer maps it to a 400 with the reason).
        """
        try:
            resp = self.client.delete(f"{self.base_url}/orders/{order_id}")
        except Exception as e:
            raise ValueError(f"Cancel request failed (order may still be live): {e}")
        if resp.status_code in (200, 204):
            with self._state_lock:
                self._orders_cached_at = 0.0
                cached = self.cached_orders.get(order_id)
                if cached:
                    cached.status = OrderStatus.CANCELLED
                    cached.updated_at = utc_now()
                    return cached.model_copy(deep=True)
            return self.get_order(order_id)
        if resp.status_code == 404:
            # Unknown to the venue: already filled, already cancelled, or the
            # id is wrong. Not an error — report the local truth.
            with self._state_lock:
                cached = self.cached_orders.get(order_id)
                return cached.model_copy(deep=True) if cached else None
        raise ValueError(
            f"Cancel failed with HTTP {resp.status_code} (order may still be live)"
        )

    def on_quote(self, quote: Quote) -> List[Trade]:
        """Update local quote cache and mark-to-market prices for positions."""
        sym = quote.symbol.upper()
        with self._state_lock:
            self.latest_quotes[sym] = quote
            if (
                quote.last is not None
                and quote.last > 0
                and self.cached_portfolio
                and sym in self.cached_portfolio.positions
            ):
                self.cached_portfolio.positions[sym].current_price = quote.last
        return []

    def reset(self, initial_capital: float = 100000.0) -> None:
        """Cancel all open orders and close positions via Alpaca REST.

        A venue-side failure must NOT look like a successful wipe: abort
        before touching the local cache, so a failed wipe leaves both books
        intact and the caller surfaces 502 (2026-11-23 review; the log-only
        follow-up still cleared the local book and desynced the two ledgers
        — 2026-11-23 second review P3-3).
        """
        import logging as _logging
        try:
            ord_resp = self.client.delete(f"{self.base_url}/orders")
            if ord_resp.status_code >= 400:
                ord_resp.raise_for_status()
            pos_resp = self.client.delete(f"{self.base_url}/positions")
            if pos_resp.status_code >= 400:
                pos_resp.raise_for_status()
        except Exception as exc:
            _logging.getLogger(__name__).error(
                "Alpaca reset could not wipe venue orders/positions: %s — "
                "the venue book may still hold live state", exc,
            )
            raise RuntimeError("Venue reset failed; local book left intact") from exc
        with self._state_lock:
            self.cached_orders.clear()
            self.cached_portfolio = None
            self._last_order_status.clear()
            self._last_filled_qty.clear()

    def get_market_clock(self, market: Optional[str] = None) -> Optional[dict]:
        """Alpaca trading clock: tells the UI 'market closed' vs 'feed degraded'."""
        now = time.time()
        with self._state_lock:
            if self._clock_cached is not None and now - self._clock_cached_at < self._clock_ttl:
                return dict(self._clock_cached)
            fallback_clock = dict(self._clock_cached) if self._clock_cached else None
        try:
            resp = self.client.get(f"{self.base_url}/clock")
            if resp.status_code != 200:
                return fallback_clock
            data = resp.json()
            clock = {
                "is_open": bool(data.get("is_open")),
                "next_open": data.get("next_open"),
                "next_close": data.get("next_close"),
            }
            with self._state_lock:
                self._clock_cached = clock
                self._clock_cached_at = now
            return dict(clock)
        except Exception:
            # A broker hiccup must not erase the last known session state.
            with self._state_lock:
                return dict(self._clock_cached) if self._clock_cached else None

    # Equity history is only written once per session close, so every open
    # terminal can share one upstream answer for minutes at a time. An empty
    # answer (fresh account / upstream hiccup) is cached far more briefly so
    # recovery is quick without hammering the venue on every page view.
    EQUITY_HISTORY_TTL: float = 300.0
    EQUITY_HISTORY_EMPTY_TTL: float = 60.0
    # Both axes are whitelisted: arbitrary strings must neither reach the
    # venue nor grow this cache without bound. Alpaca spells intraday
    # timeframes "1Min"/"5Min"/"15Min" (lowercase and "1Hour" are rejected).
    EQUITY_HISTORY_PERIODS: Dict[str, str] = {
        "1D": "1D", "1W": "1W", "1M": "1M", "3M": "3M", "1A": "1A", "ALL": "ALL",
    }
    EQUITY_HISTORY_TIMEFRAMES: Dict[str, str] = {
        "1MIN": "1Min", "5MIN": "5Min", "15MIN": "15Min", "1D": "1D",
    }

    def _account_created_at(self) -> Optional[datetime]:
        """Start of the account's first ET trading day, TTL-cached; None when
        unavailable.

        Live probing showed the venue pads pre-account entries inconsistently:
        daily series use 0.0, intraday ones have used base_value instead. The
        creation timestamp is the only reliable padding boundary — but the
        venue's intraday series starts at that day's 09:30 ET open even when
        the account was created mid-session, so the boundary is truncated to
        midnight ET rather than the creation instant itself.
        """
        now = time.time()
        with self._state_lock:
            if self._account_created_at_cache_ts and now - self._account_created_at_cache_ts < 3600:
                return self._account_created_cache
            fallback_created = self._account_created_cache
        try:
            resp = self.client.get(f"{self.base_url}/account")
            if resp.status_code != 200:
                return fallback_created
            raw = resp.json().get("created_at")
            created = datetime.fromisoformat(raw.replace("Z", "+00:00")) if raw else None
            if created is not None:
                # America/New_York, not a fixed UTC-5: the venue's intraday
                # series starts at that day's 09:30 *local* open, and a fixed
                # offset truncates to the wrong midnight half the year (EST
                # vs EDT shifts by an hour in March/November).
                boundary = created.astimezone(ZoneInfo("America/New_York"))
                boundary = datetime.combine(boundary.date(), dtime.min, tzinfo=boundary.tzinfo)
            else:
                boundary = None
        except Exception:
            return fallback_created
        with self._state_lock:
            self._account_created_cache = boundary
            self._account_created_at_cache_ts = now
        return boundary

    def get_equity_history(self, period: str = "1M", timeframe: str = "1D") -> Optional[dict]:
        """Account equity curve from Alpaca's portfolio history endpoint.

        Returns ``{"points": [{time, equity}], "base_value": float}`` or
        ``None`` when the venue has no history (fresh account) or the call
        fails; the UI renders an explicit empty state, never a fake curve.
        Entries before the account's first ET trading day (padded with 0.0
        or base_value depending on granularity) and null closes are
        skipped, not filled.
        """
        period = self.EQUITY_HISTORY_PERIODS.get(period.upper(), "1M")
        timeframe = self.EQUITY_HISTORY_TIMEFRAMES.get(timeframe.upper(), "1D")
        now = time.time()
        cache_key = f"{period}:{timeframe}"
        with self._state_lock:
            cached = self._equity_history_cache.get(cache_key)
        if cached is not None:
            ttl = self.EQUITY_HISTORY_TTL if cached[0] is not None else self.EQUITY_HISTORY_EMPTY_TTL
            if now - cached[1] < ttl:
                if cached[0] is None:
                    return None
                return {**cached[0], "points": [dict(p) for p in cached[0]["points"]]}

        try:
            resp = self.client.get(
                f"{self.base_url}/account/portfolio/history",
                params={"period": period, "timeframe": timeframe},
            )
            if resp.status_code != 200:
                result = None
            else:
                data = resp.json()
                timestamps = data.get("timestamp") or []
                equities = data.get("equity") or []
                created = self._account_created_at()
                created_ts = created.timestamp() if created else None
                points = [
                    {"time": ts, "equity": eq}
                    for ts, eq in zip(timestamps, equities)
                    if eq is not None
                    and eq > 0
                    and (created_ts is None or ts >= created_ts)
                ]
                result = None
                if len(points) >= 2:
                    result = {"points": points, "base_value": data.get("base_value")}
            with self._state_lock:
                self._equity_history_cache[cache_key] = (result, now)
            if result is None:
                return None
            return {**result, "points": [dict(p) for p in result["points"]]}
        except Exception:
            # Serve the last good curve rather than blanking the chart on a
            # transient broker hiccup; None only when nothing was ever fetched.
            with self._state_lock:
                stale = self._equity_history_cache.get(cache_key)
            if stale is None or stale[0] is None:
                return None
            return {**stale[0], "points": [dict(p) for p in stale[0]["points"]]}
