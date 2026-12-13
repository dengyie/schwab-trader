"""
Server-side persistent price trigger engine.

Simple conditional orders (STOP / STOP_LIMIT / LIMIT / TRAILING_STOP on US)
already rest at the broker. User-configured automation rules (e.g. post-fill
TP/SL pairs, cross-market percent position closes, or conditional triggers) used
to live strictly inside browser localStorage and stop watching the moment the
tab closed. This service evaluates those price triggers inside the backend
process against live feed quotes and persists rules across restarts via
``JsonStateStore``.
"""
from __future__ import annotations

import logging
import math
import threading
import uuid
from datetime import datetime
from typing import Any, Callable, Dict, List, Literal, Optional

from pydantic import BaseModel, Field

from app.core.markets import is_market_open, market_of, resolve_symbol, tick_decimals, tick_size_for, round_to_tick
from app.engine.base_broker import BaseBroker
from app.engine.state_store import JsonStateStore
from app.models.trading import Order, OrderSide, OrderStatus, OrderType, Quote, utc_now

logger = logging.getLogger(__name__)

TRIGGERS_STATE_VERSION = 1
MAX_TERMINAL_TRIGGERS = 200
TERMINAL_TRIGGER_STATUSES = frozenset({"completed", "failed", "cancelled"})


class PriceTrigger(BaseModel):
    id: str = Field(default_factory=lambda: f"trg_{uuid.uuid4().hex[:12]}")
    symbol: str
    market: str = "US"
    trigger_type: str = "conditional"  # conditional | takeProfit | stopLoss
    price_source: Literal["last", "bid", "ask", "mid"] = "last"
    operator: Literal["gte", "lte"]
    threshold: float
    side: OrderSide
    order_type: OrderType = OrderType.MARKET
    limit_price: Optional[float] = None
    quantity_mode: Literal["fixed", "percent"] = "fixed"
    quantity_value: float
    time_in_force: str = "GTC"
    linked_trigger_id: Optional[str] = None
    status: Literal["armed", "paused", "triggered", "completed", "failed", "cancelled"] = "armed"
    status_reason: Optional[str] = None
    triggered_order_id: Optional[str] = None
    last_price: Optional[float] = None
    trigger_count: int = 0
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)
    triggered_at: Optional[datetime] = None
    source: Literal["human", "ai"] = "human"
    ai_key_id: Optional[str] = None
    ai_proposal_id: Optional[str] = None
    ai_reason: Optional[str] = None
    allow_margin: Optional[bool] = None


def _observed_price(quote: Quote, source: str) -> float:
    if source == "bid" and quote.bid and quote.bid > 0:
        return float(quote.bid)
    if source == "ask" and quote.ask and quote.ask > 0:
        return float(quote.ask)
    if source == "mid":
        mid = quote.mid_price
        if mid and mid > 0:
            return float(mid)
    return float(quote.last or 0.0)


def _crossed(operator: str, prev: Optional[float], current: float, threshold: float) -> bool:
    if prev is None or not math.isfinite(prev) or not math.isfinite(current):
        return False
    if operator == "gte":
        return prev < threshold <= current
    return prev > threshold >= current


class TriggerService:
    """Thread-safe persistent price-trigger evaluator backed by live quotes."""

    def __init__(
        self,
        broker: BaseBroker,
        feed: Any = None,
        state_store: Optional[JsonStateStore] = None,
        pre_execute_guard: Optional[Callable[[PriceTrigger], Optional[str]]] = None,
    ):
        self._broker = broker
        self._feed = feed
        self._store = state_store
        self._pre_execute_guard = pre_execute_guard
        self._lock = threading.RLock()
        self._triggers: Dict[str, PriceTrigger] = {}
        self._fire_listeners: List[Callable[[PriceTrigger, Optional[Order]], None]] = []
        self._restore()

    def set_pre_execute_guard(
        self, guard: Optional[Callable[[PriceTrigger], Optional[str]]]
    ) -> None:
        self._pre_execute_guard = guard

    def register_fire_listener(
        self, listener: Callable[[PriceTrigger, Optional[Order]], None]
    ) -> None:
        self._fire_listeners.append(listener)

    def _restore(self) -> None:
        if self._store is None:
            return
        try:
            snap = self._store.load()
        except Exception as exc:
            logger.warning("Trigger store restore skipped: %s", exc)
            return
        if not snap or snap.get("version") != TRIGGERS_STATE_VERSION:
            return
        restored: Dict[str, PriceTrigger] = {}
        for raw in snap.get("triggers") or []:
            try:
                trg = PriceTrigger.model_validate(raw)
                # Recover an interrupted in-flight trigger safely to failed so it
                # cannot double-fire after a crash mid-submission.
                if trg.status == "triggered":
                    trg.status = "failed"
                    trg.status_reason = "Recovered from interrupted execution on restart"
                    trg.updated_at = utc_now()
                restored[trg.id] = trg
            except Exception:
                continue
        with self._lock:
            self._triggers = restored
            self._prune_terminal_locked()

    def _flush_locked(self) -> None:
        if self._store is None:
            return
        payload = {
            "version": TRIGGERS_STATE_VERSION,
            "saved_at": utc_now().isoformat(),
            "triggers": [t.model_dump(mode="json") for t in self._triggers.values()],
        }
        self._store.save(payload)

    def _prune_terminal_locked(self) -> None:
        terminal = [t for t in self._triggers.values() if t.status in TERMINAL_TRIGGER_STATUSES]
        excess = len(terminal) - MAX_TERMINAL_TRIGGERS
        if excess <= 0:
            return
        terminal.sort(key=lambda t: (t.created_at, t.updated_at))
        for t in terminal[:excess]:
            self._triggers.pop(t.id, None)

    def armed_symbols(self) -> List[str]:
        with self._lock:
            return sorted({t.symbol for t in self._triggers.values() if t.status == "armed"})

    def list_triggers(self) -> List[PriceTrigger]:
        with self._lock:
            rows = [t.model_copy(deep=True) for t in self._triggers.values()]
        rows.sort(key=lambda t: t.created_at, reverse=True)
        return rows

    def get_trigger(self, trigger_id: str) -> Optional[PriceTrigger]:
        with self._lock:
            trg = self._triggers.get(trigger_id)
            return trg.model_copy(deep=True) if trg is not None else None

    def create_trigger(
        self,
        *,
        trigger_id: Optional[str] = None,
        symbol: str,
        trigger_type: str = "conditional",
        price_source: Literal["last", "bid", "ask", "mid"] = "last",
        operator: Literal["gte", "lte"],
        threshold: float,
        side: OrderSide,
        order_type: OrderType = OrderType.MARKET,
        limit_price: Optional[float] = None,
        quantity_mode: Literal["fixed", "percent"] = "fixed",
        quantity_value: float,
        time_in_force: str = "GTC",
        linked_trigger_id: Optional[str] = None,
        source: Literal["human", "ai"] = "human",
        ai_key_id: Optional[str] = None,
        ai_proposal_id: Optional[str] = None,
        ai_reason: Optional[str] = None,
        allow_margin: Optional[bool] = None,
    ) -> PriceTrigger:
        ref = resolve_symbol(symbol)
        if ref is None:
            raise ValueError(f"Invalid symbol: {symbol!r}")
        if not math.isfinite(threshold) or threshold <= 0:
            raise ValueError("Trigger threshold must be a positive finite number")
        if not math.isfinite(quantity_value) or quantity_value <= 0:
            raise ValueError("Trigger quantity must be a positive finite number")
        if quantity_mode == "percent" and quantity_value > 100.0:
            raise ValueError("Percent trigger quantity_value cannot exceed 100")
        if operator not in ("gte", "lte"):
            raise ValueError("Operator must be 'gte' or 'lte'")
        if order_type == OrderType.LIMIT and (
            limit_price is None or not math.isfinite(limit_price) or limit_price <= 0
        ):
            raise ValueError("Limit triggers require a positive limit_price")
        if order_type not in (OrderType.MARKET, OrderType.LIMIT):
            raise ValueError("Trigger action order_type must be MARKET or LIMIT")

        seed_price: Optional[float] = None
        if self._feed is not None:
            try:
                latest_q = self._feed.get_latest_quote(ref.symbol)
                if latest_q is not None:
                    obs = _observed_price(latest_q, price_source)
                    if obs > 0:
                        seed_price = obs
            except Exception:
                pass

        with self._lock:
            if trigger_id and trigger_id in self._triggers:
                return self._triggers[trigger_id].model_copy(deep=True)

            trg = PriceTrigger(
                id=trigger_id or f"trg_{uuid.uuid4().hex[:12]}",
                symbol=ref.symbol,
                market=ref.market.code,
                trigger_type=trigger_type or "conditional",
                price_source=price_source,
                operator=operator,
                threshold=float(threshold),
                side=side,
                order_type=order_type,
                limit_price=float(limit_price) if limit_price else None,
                quantity_mode=quantity_mode,
                quantity_value=float(quantity_value),
                time_in_force=(time_in_force or "GTC").upper(),
                linked_trigger_id=linked_trigger_id,
                last_price=seed_price,
                source=source,
                ai_key_id=ai_key_id,
                ai_proposal_id=ai_proposal_id,
                ai_reason=ai_reason,
                allow_margin=allow_margin,
            )
            self._triggers[trg.id] = trg
            self._prune_terminal_locked()
            self._flush_locked()
            return trg.model_copy(deep=True)

    def list_active_ai_triggers_count(self, ai_key_id: str) -> int:
        with self._lock:
            return sum(
                1
                for t in self._triggers.values()
                if t.ai_key_id == ai_key_id and t.status in ("armed", "paused", "triggered")
            )

    def cancel_active_ai_triggers(self, reason: str = "Kill switch activated") -> int:
        cancelled = 0
        now = utc_now()
        with self._lock:
            for t in self._triggers.values():
                if t.source == "ai" and t.status in ("armed", "paused"):
                    t.status = "cancelled"
                    t.status_reason = reason
                    t.updated_at = now
                    cancelled += 1
            if cancelled:
                self._prune_terminal_locked()
                self._flush_locked()
        return cancelled

    def update_status(
        self, trigger_id: str, status: Literal["armed", "paused", "cancelled"]
    ) -> Optional[PriceTrigger]:
        if status not in ("armed", "paused", "cancelled"):
            raise ValueError(f"Invalid trigger status transition: {status!r}")
        with self._lock:
            trg = self._triggers.get(trigger_id)
            if trg is None:
                return None
            if trg.status in ("completed", "cancelled", "failed") and status != trg.status:
                raise ValueError(f"Terminal trigger {trigger_id} cannot transition to {status}")
            trg.status = status
            trg.updated_at = utc_now()
            if status == "armed":
                trg.status_reason = None
            elif status == "cancelled":
                trg.status_reason = trg.status_reason or "Cancelled by user"
            self._prune_terminal_locked()
            self._flush_locked()
            return trg.model_copy(deep=True)

    def delete_trigger(self, trigger_id: str) -> Optional[PriceTrigger]:
        with self._lock:
            removed = self._triggers.pop(trigger_id, None)
            if removed is not None:
                self._flush_locked()
                return removed.model_copy(deep=True)
            return None

    def clear_all(self) -> None:
        with self._lock:
            if not self._triggers:
                return
            self._triggers.clear()
            self._flush_locked()

    def _resolve_order_quantity(self, trg: PriceTrigger, observed: float) -> float:
        market = market_of(trg.symbol)
        if trg.quantity_mode == "percent":
            pct = trg.quantity_value / 100.0
            if trg.side == OrderSide.SELL:
                pos = self._broker.get_position(trg.symbol)
                if pos is None or pos.quantity <= 1e-12:
                    raise ValueError(f"No open position to close for {trg.symbol}")
                raw = pos.quantity * pct
            else:
                portfolio = self._broker.get_portfolio()
                power = (
                    float(portfolio.cash)
                    if trg.allow_margin is False
                    else max(float(portfolio.buying_power), float(portfolio.cash))
                )
                rate = float(portfolio.fx_rates.get(market.currency, 0.0) or 0.0)
                if rate <= 0:
                    from app.engine.fx_service import _FALLBACK_PER_USD
                    per_usd = float(_FALLBACK_PER_USD.get(market.currency, 1.0))
                    rate = (1.0 / per_usd) if per_usd > 0 else 1.0
                ref_price = (
                    trg.limit_price
                    if (trg.order_type == OrderType.LIMIT and trg.limit_price)
                    else observed * 1.05
                )
                if ref_price <= 0:
                    raise ValueError("Invalid reference price for percent buy trigger")
                raw = (power / rate) * pct / ref_price
        else:
            raw = trg.quantity_value

        if market.supports_fractional:
            qty = round(raw, market.qty_decimals or 8)
            if qty <= 0:
                raise ValueError(f"Calculated order quantity too small for {trg.symbol}")
            return qty
        lot = max(1, market.lot_size)
        qty_int = int(math.floor(raw / lot) * lot)
        if qty_int <= 0:
            raise ValueError(
                f"Calculated quantity below 1 board lot ({lot}) for {trg.symbol}"
            )
        return float(qty_int)

    def on_quote(self, quote: Quote) -> List[PriceTrigger]:
        symbol = quote.symbol.upper()
        to_fire: List[tuple[PriceTrigger, float]] = []
        market = market_of(symbol)
        dirty_baseline = False

        with self._lock:
            candidates = [
                t for t in self._triggers.values()
                if t.symbol == symbol and t.status == "armed"
            ]
            if not candidates:
                return []

            for trg in candidates:
                observed = _observed_price(quote, trg.price_source)
                if observed <= 0:
                    continue
                prev = trg.last_price
                if not _crossed(trg.operator, prev, observed, trg.threshold):
                    if prev != observed:
                        trg.last_price = observed
                        dirty_baseline = True
                    continue
                # Do not burn a one-shot market-order trigger or overwrite prev baseline while shut.
                if (
                    trg.order_type == OrderType.MARKET
                    and not market.is_24_7
                    and not is_market_open(market)
                ):
                    trg.status_reason = "Waiting for market session open"
                    dirty_baseline = True
                    continue
                if prev != observed:
                    trg.last_price = observed
                    dirty_baseline = True

                trg.status = "triggered"
                trg.trigger_count += 1
                trg.triggered_at = utc_now()
                trg.updated_at = utc_now()
                trg.status_reason = f"Triggered at {observed:g}"
                to_fire.append((trg.model_copy(deep=True), observed))

            if to_fire:
                self._flush_locked()
            elif dirty_baseline:
                # Only update baseline in RAM without disk flush every tick.
                pass

        fired_results: List[PriceTrigger] = []
        for snapshot, observed in to_fire:
            submitted_order: Optional[Order] = None
            err_msg: Optional[str] = None
            blocked_by_guard: Optional[str] = None
            if snapshot.source == "ai" and self._pre_execute_guard is not None:
                try:
                    blocked_by_guard = self._pre_execute_guard(snapshot)
                except Exception as exc:
                    blocked_by_guard = f"AI guard failure: {exc}"
            if blocked_by_guard:
                err_msg = blocked_by_guard
            else:
                try:
                    qty = self._resolve_order_quantity(snapshot, observed)
                    limit_p = snapshot.limit_price
                    if limit_p is not None and limit_p > 0:
                        tick = tick_size_for(market, limit_p)
                        limit_p = round(round_to_tick(limit_p, tick), max(6, tick_decimals(tick) + 2))
                    from app.engine.matching_engine import order_attribution_context

                    with order_attribution_context(
                        source=snapshot.source,
                        ai_key_id=snapshot.ai_key_id,
                        ai_proposal_id=snapshot.ai_proposal_id,
                        ai_reason=snapshot.ai_reason,
                    ):
                        submitted_order = self._broker.submit_order(
                            symbol=snapshot.symbol,
                            side=snapshot.side,
                            order_type=snapshot.order_type,
                            quantity=qty,
                            price=limit_p if snapshot.order_type == OrderType.LIMIT else None,
                            time_in_force=snapshot.time_in_force,
                        )
                    if snapshot.source == "ai" and submitted_order is not None:
                        submitted_order.source = "ai"
                        submitted_order.ai_key_id = snapshot.ai_key_id
                        submitted_order.ai_proposal_id = snapshot.ai_proposal_id
                        submitted_order.ai_reason = snapshot.ai_reason
                except Exception as exc:
                    err_msg = str(exc)
                    logger.warning("Server trigger %s execution failed: %s", snapshot.id, exc)

            with self._lock:
                live = self._triggers.get(snapshot.id)
                accepted_order = (
                    submitted_order
                    if (submitted_order is not None and submitted_order.status != OrderStatus.REJECTED)
                    else None
                )
                if live is not None:
                    live.updated_at = utc_now()
                    if accepted_order is not None:
                        live.status = "completed"
                        live.triggered_order_id = accepted_order.order_id
                        live.status_reason = None
                        if live.linked_trigger_id:
                            sibling = self._triggers.get(live.linked_trigger_id)
                            if (
                                sibling is not None
                                and sibling.status in ("armed", "paused")
                                and sibling.source == live.source
                                and sibling.ai_key_id == live.ai_key_id
                            ):
                                sibling.status = "cancelled"
                                sibling.status_reason = "OCO cancelled by linked trigger"
                                sibling.updated_at = utc_now()
                    elif blocked_by_guard:
                        live.status = "cancelled"
                        live.status_reason = blocked_by_guard
                    else:
                        live.status = "failed"
                        live.status_reason = (
                            submitted_order.reject_reason
                            if (submitted_order is not None and submitted_order.reject_reason)
                            else (err_msg or "Execution failed")
                        )
                    self._prune_terminal_locked()
                    self._flush_locked()
                    final_copy = live.model_copy(deep=True)
                else:
                    final_copy = snapshot
            fired_results.append(final_copy)
            for listener in self._fire_listeners:
                try:
                    listener(final_copy, accepted_order)
                except Exception:
                    pass

        return fired_results
