"""
Deterministic AI Policy & Risk Guardrails + HITL Proposal + Kill Switch Engine.

Every mutating action submitted by an ``agent`` principal flows through the
7-layer guard before hitting a broker or TriggerService:
  1. Kill Switch (global & per-key active status)
  2. Three-state Circuit Breaker (CLOSED / OPEN / HALF_OPEN; daily drawdown & rejections)
  3. Reason & idempotency enforcement
  4. Market domain rules (`markets.py`) + allowed markets/symbols
  5. Hourly frequency limit + per-symbol cooldown
  6. FX-normalized USD caps (per-order, daily volume, concentration, margin, short)
  7. Execution routing (`dry_run` / `hitl` / `auto_with_overflow_hitl` / `auto_strict`)
"""
from __future__ import annotations

import math
import threading
import uuid
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Callable, Dict, List, Optional

from app.core.ai_auth import AiKeyStore
from app.core.markets import resolve_symbol, validate_order
from app.engine.ai_audit import AiAuditStore
from app.engine.state_store import JsonStateStore
from app.models.ai import (
    AiGlobalControlConfig,
    AiGlobalPolicyPatchRequest,
    AiKeyRecord,
    AiProposal,
    AuthPrincipal,
    CircuitResetRequest,
    KillSwitchRequest,
)
from app.models.trading import (
    Order,
    OrderSide,
    OrderStatus,
    OrderType,
    Portfolio,
    Quote,
    utc_now,
)

AI_CONFIG_VERSION = 1
_TERMINAL_ORDER_STATUSES = {
    OrderStatus.FILLED,
    OrderStatus.CANCELLED,
    OrderStatus.REJECTED,
}


@dataclass
class GuardEvaluation:
    outcome: str  # "allow" | "hitl" | "dry_run" | "block"
    status_code: int = 200
    block_code: Optional[str] = None
    detail: Optional[str] = None
    symbol: str = ""
    market: str = "US"
    currency: str = "USD"
    ref_price: float = 0.0
    estimated_usd: float = 0.0
    proposal: Optional[AiProposal] = None
    key_record: Optional[AiKeyRecord] = None
    checks: List[str] = None  # type: ignore[assignment]

    def __post_init__(self) -> None:
        if self.checks is None:
            self.checks = []


class AiRiskGuard:
    """Deterministic risk gatekeeper and Kill-Switch / Circuit-Breaker coordinator."""

    def __init__(
        self,
        *,
        key_store: AiKeyStore,
        audit_store: AiAuditStore,
        state_dir: Optional[str] = None,
        event_listener: Optional[Callable[[str, Dict[str, Any]], None]] = None,
    ):
        self._keys = key_store
        self._audit = audit_store
        self._cfg_store = (
            JsonStateStore(state_dir, "ai_config.json") if state_dir else None
        )
        self._lock = threading.RLock()
        self._config = AiGlobalControlConfig()
        self._event_listener = event_listener
        self._load_config()

    def set_event_listener(
        self, listener: Optional[Callable[[str, Dict[str, Any]], None]]
    ) -> None:
        self._event_listener = listener

    def _emit(self, event_type: str, data: Dict[str, Any]) -> None:
        if self._event_listener is not None:
            try:
                self._event_listener(event_type, data)
            except Exception:
                pass

    def _load_config(self) -> None:
        if self._cfg_store is None:
            return
        snap = self._cfg_store.load()
        raw = (snap or {}).get("config")
        if isinstance(raw, dict):
            try:
                self._config = AiGlobalControlConfig(**raw)
            except Exception:
                pass

    def _save_config_locked(self) -> None:
        if self._cfg_store is None:
            return
        self._cfg_store.save(
            {
                "version": AI_CONFIG_VERSION,
                "saved_at": utc_now().isoformat(),
                "config": self._config.model_dump(mode="json"),
            }
        )

    def get_config(self) -> AiGlobalControlConfig:
        with self._lock:
            return self._config.model_copy(deep=True)

    def patch_config(self, req: AiGlobalPolicyPatchRequest) -> AiGlobalControlConfig:
        with self._lock:
            if req.max_daily_drawdown_pct is not None:
                self._config.max_daily_drawdown_pct = req.max_daily_drawdown_pct
            if req.max_consecutive_rejections is not None:
                self._config.max_consecutive_rejections = req.max_consecutive_rejections
            if req.proposal_ttl_seconds is not None:
                self._config.proposal_ttl_seconds = req.proposal_ttl_seconds
            if req.max_price_drift_pct is not None:
                self._config.max_price_drift_pct = req.max_price_drift_pct
            self._save_config_locked()
            return self._config.model_copy(deep=True)

    # -- FX & Price Normalization -----------------------------------------
    @staticmethod
    def _usd_per_unit(portfolio: Optional[Portfolio], currency: str, fx_fn: Optional[Callable[[str], float]]) -> float:
        cur = (currency or "USD").upper()
        if cur == "USD":
            return 1.0
        if fx_fn is not None:
            rate = float(fx_fn(cur))
            if rate > 0 and math.isfinite(rate):
                return rate
        if portfolio and portfolio.fx_rates and cur in portfolio.fx_rates:
            rate = float(portfolio.fx_rates[cur])
            if rate > 0 and math.isfinite(rate):
                return rate
        return 1.0

    @staticmethod
    def _resolve_ref_price(
        *,
        side: OrderSide,
        order_type: OrderType,
        limit_price: Optional[float],
        stop_price: Optional[float],
        quote: Optional[Quote],
        fallback_threshold: Optional[float] = None,
    ) -> float:
        if order_type == OrderType.LIMIT and limit_price and limit_price > 0:
            return float(limit_price)
        if stop_price and stop_price > 0:
            return float(stop_price)
        if quote is not None:
            if side == OrderSide.BUY and quote.ask and quote.ask > 0:
                return float(quote.ask)
            if side == OrderSide.SELL and quote.bid and quote.bid > 0:
                return float(quote.bid)
            if quote.last and quote.last > 0:
                return float(quote.last)
            if quote.mid_price and quote.mid_price > 0:
                return float(quote.mid_price)
        if fallback_threshold and fallback_threshold > 0:
            return float(fallback_threshold)
        return 0.0

    # -- Drawdown & Circuit Breaker ---------------------------------------
    def sync_daily_equity_baseline(self, portfolio: Optional[Portfolio]) -> None:
        if portfolio is None:
            return
        equity = float(portfolio.total_equity)
        if equity <= 0:
            return
        today = utc_now().strftime("%Y-%m-%d")
        opened_event: Optional[Dict[str, Any]] = None
        with self._lock:
            if self._config.day_anchor_utc != today or not self._config.day_start_equity:
                self._config.day_anchor_utc = today
                self._config.day_start_equity = equity
                self._save_config_locked()
                return
            start_eq = float(self._config.day_start_equity)
            if start_eq > 0 and self._config.circuit_state == "CLOSED":
                dd_pct = max(0.0, ((start_eq - equity) / start_eq) * 100.0)
                if dd_pct >= self._config.max_daily_drawdown_pct:
                    reason = (
                        f"Daily equity drawdown {dd_pct:.2f}% reached circuit limit "
                        f"{self._config.max_daily_drawdown_pct:.2f}%"
                    )
                    self._config.circuit_state = "OPEN"
                    self._config.circuit_opened_at = utc_now()
                    self._config.circuit_reason = reason
                    self._save_config_locked()
                    opened_event = {
                        "circuit_state": "OPEN",
                        "reason": reason,
                        "opened_at": self._config.circuit_opened_at.isoformat(),
                    }
        if opened_event is not None:
            self._audit.log_event(
                actor_role="system",
                action="circuit.auto_open",
                outcome="blocked",
                block_code="AI_CIRCUIT_OPEN",
                reason_text=opened_event["reason"],
            )
            self._emit("AI_CIRCUIT_OPENED", opened_event)

    def record_rejection_outcome(self, key_id: Optional[str] = None) -> None:
        opened_event: Optional[Dict[str, Any]] = None
        with self._lock:
            self._config.consecutive_rejections += 1
            if key_id:
                self._audit.increment_daily_usage(key_id, reject_delta=1)
            if (
                self._config.circuit_state == "CLOSED"
                and self._config.consecutive_rejections >= self._config.max_consecutive_rejections
            ):
                reason = (
                    f"Consecutive AI rejections reached {self._config.consecutive_rejections}"
                )
                self._config.circuit_state = "OPEN"
                self._config.circuit_opened_at = utc_now()
                self._config.circuit_reason = reason
                opened_event = {
                    "circuit_state": "OPEN",
                    "reason": reason,
                    "opened_at": self._config.circuit_opened_at.isoformat(),
                }
            self._save_config_locked()
        if opened_event is not None:
            self._audit.log_event(
                actor_role="system",
                action="circuit.auto_open",
                outcome="blocked",
                ai_key_id=key_id,
                block_code="AI_CIRCUIT_OPEN",
                reason_text=opened_event["reason"],
            )
            self._emit("AI_CIRCUIT_OPENED", opened_event)

    def record_success_outcome(self) -> None:
        closed_from_half_open = False
        with self._lock:
            changed = False
            if self._config.consecutive_rejections != 0:
                self._config.consecutive_rejections = 0
                changed = True
            if self._config.circuit_state == "HALF_OPEN":
                self._config.circuit_state = "CLOSED"
                self._config.circuit_opened_at = None
                self._config.circuit_reason = None
                closed_from_half_open = True
                changed = True
            if changed:
                self._save_config_locked()
        if closed_from_half_open:
            self._audit.log_event(
                actor_role="system",
                action="circuit.auto_close",
                outcome="allowed",
                reason_text="Circuit promoted HALF_OPEN -> CLOSED after successful execution",
            )

    def reset_circuit(self, req: CircuitResetRequest) -> AiGlobalControlConfig:
        with self._lock:
            self._config.circuit_state = req.target_state
            self._config.consecutive_rejections = 0
            if req.target_state == "CLOSED":
                self._config.circuit_opened_at = None
                self._config.circuit_reason = None
            else:
                self._config.circuit_reason = req.note or "Reset to HALF_OPEN probe"
            self._save_config_locked()
            cfg = self._config.model_copy(deep=True)
        self._audit.log_event(
            actor_role="owner",
            action="circuit.reset",
            outcome="allowed",
            reason_text=f"Circuit set to {req.target_state}: {req.note or ''}".strip(),
        )
        return cfg

    # -- Kill Switch ------------------------------------------------------
    def set_kill_switch(
        self,
        req: KillSwitchRequest,
        *,
        broker: Any = None,
        trigger_service: Any = None,
        client_ip: Optional[str] = None,
    ) -> Dict[str, Any]:
        now = utc_now()
        with self._lock:
            self._config.kill_switch_active = bool(req.active)
            self._config.kill_switch_reason = (
                req.reason or ("Emergency kill switch engaged" if req.active else "Kill switch released")
            )
            self._config.kill_switch_updated_at = now
            self._save_config_locked()

        rejected_ids: List[str] = []
        cancelled_orders = 0
        cancelled_triggers = 0

        if req.active:
            rejected_ids = self._audit.reject_all_pending(
                reason=self._config.kill_switch_reason or "Kill switch activated"
            )
            for pid in rejected_ids:
                self._emit(
                    "AI_PROPOSAL_RESOLVED",
                    {
                        "proposal_id": pid,
                        "status": "REJECTED",
                        "resolved_by": "system",
                        "note": self._config.kill_switch_reason,
                    },
                )
            if req.cancel_open_ai_orders and broker is not None:
                attrs = self._audit.all_order_attributions()
                for ord_obj in broker.get_orders():
                    if ord_obj.status in _TERMINAL_ORDER_STATUSES:
                        continue
                    attr = attrs.get(ord_obj.order_id)
                    if (attr and attr.get("source") == "ai") or ord_obj.source == "ai":
                        try:
                            if broker.cancel_order(ord_obj.order_id):
                                cancelled_orders += 1
                        except Exception:
                            pass
            if req.cancel_armed_ai_triggers and trigger_service is not None:
                cancelled_triggers = trigger_service.cancel_active_ai_triggers(
                    reason=self._config.kill_switch_reason or "Kill switch activated"
                )

        self._audit.log_event(
            actor_role="owner",
            action="kill_switch.toggle",
            outcome="allowed",
            reason_text=(
                f"active={req.active}; reason={self._config.kill_switch_reason}; "
                f"cancelled_orders={cancelled_orders}; cancelled_triggers={cancelled_triggers}; "
                f"rejected_proposals={len(rejected_ids)}"
            ),
            client_ip=client_ip,
        )
        payload = {
            "active": self._config.kill_switch_active,
            "reason": self._config.kill_switch_reason,
            "updated_at": now.isoformat(),
            "cancelled_orders": cancelled_orders,
            "cancelled_triggers": cancelled_triggers,
            "rejected_proposals": len(rejected_ids),
        }
        self._emit("AI_KILL_SWITCH_CHANGED", payload)
        return payload

    # -- Helper: reject + audit cleanly ----------------------------------
    def _block(
        self,
        *,
        principal: AuthPrincipal,
        key_rec: Optional[AiKeyRecord],
        action: str,
        symbol: str,
        market: str,
        status_code: int,
        block_code: str,
        detail: str,
        estimated_usd: float = 0.0,
        client_ip: Optional[str] = None,
        count_circuit_failure: bool = False,
    ) -> GuardEvaluation:
        self._audit.log_event(
            actor_role=principal.role,
            action=action,
            outcome="blocked",
            ai_key_id=principal.key_id,
            key_prefix=key_rec.key_prefix if key_rec else None,
            symbol=symbol or None,
            market=market or None,
            notional_usd=round(estimated_usd, 2) if estimated_usd > 0 else None,
            block_code=block_code,
            reason_text=detail,
            client_ip=client_ip,
        )
        if count_circuit_failure:
            self.record_rejection_outcome(principal.key_id)
        return GuardEvaluation(
            outcome="block",
            status_code=status_code,
            block_code=block_code,
            detail=detail,
            symbol=symbol,
            market=market,
            estimated_usd=estimated_usd,
            key_record=key_rec,
        )

    # -- Core 7-Layer Order Evaluation ------------------------------------
    def evaluate_order(
        self,
        *,
        principal: AuthPrincipal,
        raw_payload: Dict[str, Any],
        symbol: str,
        market_opt: Optional[str],
        side: OrderSide,
        order_type: OrderType,
        quantity: float,
        price: Optional[float],
        stop_price: Optional[float],
        ai_reason: Optional[str],
        confidence: Optional[float],
        quote: Optional[Quote],
        portfolio: Optional[Portfolio],
        fx_fn: Optional[Callable[[str], float]],
        client_ip: Optional[str] = None,
        dry_run_requested: bool = False,
        client_order_id: Optional[str] = None,
    ) -> GuardEvaluation:
        key_rec = self._keys.get_key(principal.key_id or "")
        if key_rec is None or key_rec.status != "active":
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=symbol,
                market=market_opt or "",
                status_code=403,
                block_code="AI_KEY_INACTIVE",
                detail="Agent API key is unavailable or inactive",
                client_ip=client_ip,
            )

        checks: List[str] = []
        policy = key_rec.policy

        # Gate 1: Kill Switch
        with self._lock:
            ks_active = self._config.kill_switch_active
            ks_reason = self._config.kill_switch_reason
            circuit_state = self._config.circuit_state
            circuit_reason = self._config.circuit_reason
            ttl_sec = self._config.proposal_ttl_seconds
        if ks_active:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=symbol,
                market=market_opt or "",
                status_code=423,
                block_code="AI_KILL_SWITCH_ACTIVE",
                detail=f"AI kill switch is active: {ks_reason or 'manual stop'}",
                client_ip=client_ip,
            )
        checks.append("kill_switch:ok")

        # Gate 2: Daily drawdown & Circuit Breaker
        self.sync_daily_equity_baseline(portfolio)
        with self._lock:
            circuit_state = self._config.circuit_state
            circuit_reason = self._config.circuit_reason
        if circuit_state == "OPEN":
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=symbol,
                market=market_opt or "",
                status_code=423,
                block_code="AI_CIRCUIT_OPEN",
                detail=f"AI circuit breaker is OPEN: {circuit_reason or 'risk trip'}",
                client_ip=client_ip,
            )
        checks.append(f"circuit:{circuit_state}")

        # Gate 3: Reason & Idempotency
        reason_clean = (ai_reason or "").strip()
        if policy.require_reason and not reason_clean:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=symbol,
                market=market_opt or "",
                status_code=400,
                block_code="AI_REASON_REQUIRED",
                detail="Agent orders must supply a non-empty ai_reason",
                client_ip=client_ip,
                count_circuit_failure=True,
            )
        if not dry_run_requested and policy.execution_mode in ("auto_with_overflow_hitl", "auto_strict"):
            if not (client_order_id or "").strip():
                return self._block(
                    principal=principal,
                    key_rec=key_rec,
                    action="order.submit",
                    symbol=symbol,
                    market=market_opt or "",
                    status_code=400,
                    block_code="AI_CLIENT_ORDER_ID_REQUIRED",
                    detail="Autonomous agent order placement requires client_order_id",
                    client_ip=client_ip,
                    count_circuit_failure=True,
                )
        checks.append("reason_and_idempotency:ok")

        # Gate 4: Market Domain & Symbol Allowlist
        ref = resolve_symbol(symbol, market_opt)
        if ref is None:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=symbol,
                market=market_opt or "",
                status_code=400,
                block_code="INVALID_SYMBOL",
                detail=f"Unsupported symbol: {symbol!r}",
                client_ip=client_ip,
                count_circuit_failure=True,
            )
        canon_sym = ref.symbol
        market_code = ref.market.code
        currency = ref.market.currency

        if policy.allowed_markets and market_code not in policy.allowed_markets:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_MARKET_FORBIDDEN",
                detail=f"Market {market_code} is not allowed for this Agent Key",
                client_ip=client_ip,
                count_circuit_failure=True,
            )
        if canon_sym.upper() in policy.blocked_symbols:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_SYMBOL_BLOCKED",
                detail=f"Symbol {canon_sym} is blocked for this Agent Key",
                client_ip=client_ip,
                count_circuit_failure=True,
            )
        if policy.allowed_symbols and canon_sym.upper() not in policy.allowed_symbols:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_SYMBOL_NOT_ALLOWLISTED",
                detail=f"Symbol {canon_sym} is not in allowed_symbols",
                client_ip=client_ip,
                count_circuit_failure=True,
            )

        # Standard exchange rules (lot size, ticks, T+1 / bands)
        held_pos = portfolio.positions.get(canon_sym) if portfolio else None
        validate_err: Optional[str] = None
        try:
            validate_order(
                ref.market,
                canon_sym,
                side.value,
                order_type.value,
                quantity,
                price=price,
                stop_price=stop_price,
                prev_close=quote.prev_close if quote else None,
                position=held_pos,
            )
        except ValueError as exc:
            validate_err = str(exc)
        if validate_err:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=400,
                block_code="MARKET_RULE_REJECTED",
                detail=validate_err,
                client_ip=client_ip,
                count_circuit_failure=True,
            )
        checks.append("market_and_allowlist:ok")

        # Gate 5: Rate Limit & Symbol Cooldown
        if not dry_run_requested:
            recent_writes = self._audit.count_recent_key_writes(key_rec.key_id, window_seconds=3600)
            if recent_writes >= policy.max_orders_per_hour:
                return self._block(
                    principal=principal,
                    key_rec=key_rec,
                    action="order.submit",
                    symbol=canon_sym,
                    market=market_code,
                    status_code=429,
                    block_code="AI_RATE_LIMIT_EXCEEDED",
                    detail=f"Hourly limit ({policy.max_orders_per_hour}) reached for Agent Key",
                    client_ip=client_ip,
                )
            age_s = self._audit.last_symbol_write_age_seconds(key_rec.key_id, canon_sym)
            if age_s is not None and age_s < policy.cooldown_seconds:
                return self._block(
                    principal=principal,
                    key_rec=key_rec,
                    action="order.submit",
                    symbol=canon_sym,
                    market=market_code,
                    status_code=429,
                    block_code="AI_SYMBOL_COOLDOWN",
                    detail=f"Cooldown {policy.cooldown_seconds}s active for {canon_sym}",
                    client_ip=client_ip,
                )
        checks.append("rate_and_cooldown:ok")

        # Gate 6: FX-Normalized Exposure & Capital
        ref_price = self._resolve_ref_price(
            side=side,
            order_type=order_type,
            limit_price=price,
            stop_price=stop_price,
            quote=quote,
        )
        if ref_price <= 0:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=400,
                block_code="NO_VALID_QUOTE",
                detail=f"Cannot price AI order for {canon_sym}: no live quote or limit price",
                client_ip=client_ip,
                count_circuit_failure=True,
            )
        usd_rate = self._usd_per_unit(portfolio, currency, fx_fn)
        estimated_usd = round(quantity * ref_price * usd_rate, 2)

        if estimated_usd > policy.max_order_usd:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_MAX_ORDER_USD_EXCEEDED",
                detail=(
                    f"Estimated order ${estimated_usd:.2f} exceeds key max_order_usd "
                    f"${policy.max_order_usd:.2f}"
                ),
                estimated_usd=estimated_usd,
                client_ip=client_ip,
                count_circuit_failure=True,
            )

        _, daily_vol_usd, _ = self._audit.get_daily_usage(key_rec.key_id)
        if not dry_run_requested and (daily_vol_usd + estimated_usd) > policy.max_daily_volume_usd:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="order.submit",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_DAILY_VOLUME_EXCEEDED",
                detail=(
                    f"Daily AI volume (${daily_vol_usd:.2f} + ${estimated_usd:.2f}) exceeds "
                    f"cap ${policy.max_daily_volume_usd:.2f}"
                ),
                estimated_usd=estimated_usd,
                client_ip=client_ip,
                count_circuit_failure=True,
            )

        if portfolio is not None:
            if side == OrderSide.BUY:
                if not policy.allow_margin and estimated_usd > portfolio.cash + 1e-6:
                    return self._block(
                        principal=principal,
                        key_rec=key_rec,
                        action="order.submit",
                        symbol=canon_sym,
                        market=market_code,
                        status_code=403,
                        block_code="AI_MARGIN_FORBIDDEN",
                        detail=(
                            f"Order ${estimated_usd:.2f} exceeds cash ${portfolio.cash:.2f} "
                            "(allow_margin=false)"
                        ),
                        estimated_usd=estimated_usd,
                        client_ip=client_ip,
                        count_circuit_failure=True,
                    )
                cur_pos_usd = (
                    portfolio.position_usd(held_pos) if held_pos else 0.0
                )
                total_eq = max(1.0, float(portfolio.total_equity))
                projected_pct = (cur_pos_usd + estimated_usd) / total_eq
                if projected_pct > policy.max_position_pct + 1e-9:
                    return self._block(
                        principal=principal,
                        key_rec=key_rec,
                        action="order.submit",
                        symbol=canon_sym,
                        market=market_code,
                        status_code=403,
                        block_code="AI_CONCENTRATION_LIMIT",
                        detail=(
                            f"Projected {canon_sym} allocation {projected_pct * 100:.1f}% "
                            f"exceeds max_position_pct {policy.max_position_pct * 100:.1f}%"
                        ),
                        estimated_usd=estimated_usd,
                        client_ip=client_ip,
                        count_circuit_failure=True,
                    )
            else:
                held_qty = held_pos.quantity if held_pos else 0.0
                if not policy.allow_short_sell and quantity > held_qty + 1e-9:
                    return self._block(
                        principal=principal,
                        key_rec=key_rec,
                        action="order.submit",
                        symbol=canon_sym,
                        market=market_code,
                        status_code=403,
                        block_code="AI_SHORT_SELL_FORBIDDEN",
                        detail=(
                            f"Sell quantity {quantity} exceeds held {held_qty} "
                            "(allow_short_sell=false)"
                        ),
                        estimated_usd=estimated_usd,
                        client_ip=client_ip,
                        count_circuit_failure=True,
                    )
        checks.append(f"fx_capital(${estimated_usd:.2f}):ok")

        # Gate 7: Execution Mode Routing (Scope overrides policy!)
        if dry_run_requested or policy.execution_mode == "dry_run":
            self._audit.log_event(
                actor_role=principal.role,
                action="order.dry_run",
                outcome="dry_run",
                ai_key_id=key_rec.key_id,
                key_prefix=key_rec.key_prefix,
                symbol=canon_sym,
                market=market_code,
                notional_usd=estimated_usd,
                reason_text=reason_clean or "dry_run",
                client_ip=client_ip,
            )
            return GuardEvaluation(
                outcome="dry_run",
                status_code=200,
                symbol=canon_sym,
                market=market_code,
                currency=currency,
                ref_price=ref_price,
                estimated_usd=estimated_usd,
                key_record=key_rec,
                checks=checks,
            )

        must_hitl = (
            (not principal.has_scope("trade:execute"))
            or circuit_state == "HALF_OPEN"
            or policy.execution_mode == "hitl"
            or (
                policy.execution_mode == "auto_with_overflow_hitl"
                and estimated_usd > policy.hitl_threshold_usd
            )
        )
        if must_hitl:
            now = utc_now()
            prop = AiProposal(
                proposal_id=f"prop_{uuid.uuid4().hex[:12]}",
                ai_key_id=key_rec.key_id,
                key_name=key_rec.name,
                action_type="order",
                symbol=canon_sym,
                market=market_code,
                currency=currency,
                payload=dict(raw_payload, symbol=canon_sym, market=market_code),
                ref_price=ref_price,
                estimated_usd=estimated_usd,
                ai_reason=reason_clean or "Agent order proposal",
                confidence=confidence,
                status="PENDING",
                created_at=now,
                expires_at=now + timedelta(seconds=ttl_sec),
            )
            self._audit.create_proposal(prop)
            self._audit.log_event(
                actor_role=principal.role,
                action="order.propose",
                outcome="queued_hitl",
                ai_key_id=key_rec.key_id,
                key_prefix=key_rec.key_prefix,
                symbol=canon_sym,
                market=market_code,
                notional_usd=estimated_usd,
                reason_text=prop.ai_reason,
                related_id=prop.proposal_id,
                client_ip=client_ip,
            )
            self._emit("AI_PROPOSAL_PENDING", prop.model_dump(mode="json"))
            return GuardEvaluation(
                outcome="hitl",
                status_code=202,
                symbol=canon_sym,
                market=market_code,
                currency=currency,
                ref_price=ref_price,
                estimated_usd=estimated_usd,
                proposal=prop,
                key_record=key_rec,
                checks=checks,
            )

        # Direct auto execution allowed
        return GuardEvaluation(
            outcome="allow",
            status_code=200,
            symbol=canon_sym,
            market=market_code,
            currency=currency,
            ref_price=ref_price,
            estimated_usd=estimated_usd,
            key_record=key_rec,
            checks=checks,
        )

    # -- Trigger Evaluation (Creation-Time & Fire-Time) -------------------
    def evaluate_trigger_create(
        self,
        *,
        principal: AuthPrincipal,
        raw_payload: Dict[str, Any],
        symbol: str,
        market_opt: Optional[str],
        side: OrderSide,
        order_type: OrderType,
        threshold: float,
        limit_price: Optional[float],
        quantity_mode: str,
        quantity_value: float,
        ai_reason: Optional[str],
        confidence: Optional[float],
        quote: Optional[Quote],
        portfolio: Optional[Portfolio],
        fx_fn: Optional[Callable[[str], float]],
        active_ai_triggers_count: int,
        client_ip: Optional[str] = None,
        dry_run_requested: bool = False,
    ) -> GuardEvaluation:
        key_rec = self._keys.get_key(principal.key_id or "")
        if key_rec is None or key_rec.status != "active":
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=symbol,
                market=market_opt or "",
                status_code=403,
                block_code="AI_KEY_INACTIVE",
                detail="Agent API key is inactive",
                client_ip=client_ip,
            )

        policy = key_rec.policy
        with self._lock:
            ks_active = self._config.kill_switch_active
            ks_reason = self._config.kill_switch_reason
            circuit_state = self._config.circuit_state
            ttl_sec = self._config.proposal_ttl_seconds
        if ks_active:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=symbol,
                market=market_opt or "",
                status_code=423,
                block_code="AI_KILL_SWITCH_ACTIVE",
                detail=f"AI kill switch is active: {ks_reason or 'manual stop'}",
                client_ip=client_ip,
            )
        if not policy.allow_triggers:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=symbol,
                market=market_opt or "",
                status_code=403,
                block_code="AI_TRIGGERS_FORBIDDEN",
                detail="This Agent Key is not permitted to create triggers",
                client_ip=client_ip,
            )
        if circuit_state == "OPEN":
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=symbol,
                market=market_opt or "",
                status_code=423,
                block_code="AI_CIRCUIT_OPEN",
                detail="AI circuit breaker is OPEN",
                client_ip=client_ip,
            )

        reason_clean = (ai_reason or "").strip()
        if policy.require_reason and not reason_clean:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=symbol,
                market=market_opt or "",
                status_code=400,
                block_code="AI_REASON_REQUIRED",
                detail="Agent triggers must supply a non-empty ai_reason",
                client_ip=client_ip,
            )

        ref = resolve_symbol(symbol, market_opt)
        if ref is None:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=symbol,
                market=market_opt or "",
                status_code=400,
                block_code="INVALID_SYMBOL",
                detail=f"Unsupported symbol: {symbol!r}",
                client_ip=client_ip,
            )
        canon_sym = ref.symbol
        market_code = ref.market.code
        currency = ref.market.currency

        if policy.allowed_markets and market_code not in policy.allowed_markets:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_MARKET_FORBIDDEN",
                detail=f"Market {market_code} is not allowed for triggers",
                client_ip=client_ip,
            )
        if canon_sym.upper() in policy.blocked_symbols or (
            policy.allowed_symbols and canon_sym.upper() not in policy.allowed_symbols
        ):
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_SYMBOL_BLOCKED",
                detail=f"Symbol {canon_sym} is not allowed for this Agent Key",
                client_ip=client_ip,
            )
        if active_ai_triggers_count >= policy.max_open_triggers:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_MAX_OPEN_TRIGGERS",
                detail=f"Max active triggers ({policy.max_open_triggers}) reached for this key",
                client_ip=client_ip,
            )

        ref_price = self._resolve_ref_price(
            side=side,
            order_type=order_type,
            limit_price=limit_price,
            stop_price=None,
            quote=quote,
            fallback_threshold=threshold,
        )
        usd_rate = self._usd_per_unit(portfolio, currency, fx_fn)
        if quantity_mode == "percent":
            if side == OrderSide.SELL and portfolio and canon_sym in portfolio.positions:
                base_usd = portfolio.position_usd(portfolio.positions[canon_sym])
            else:
                base_usd = float(portfolio.cash if portfolio else 0.0)
            estimated_usd = round(base_usd * (quantity_value / 100.0), 2)
        else:
            estimated_usd = round(quantity_value * max(0.0, ref_price) * usd_rate, 2)

        if estimated_usd > policy.max_order_usd:
            return self._block(
                principal=principal,
                key_rec=key_rec,
                action="trigger.create",
                symbol=canon_sym,
                market=market_code,
                status_code=403,
                block_code="AI_MAX_ORDER_USD_EXCEEDED",
                detail=f"Trigger notional ${estimated_usd:.2f} exceeds max_order_usd ${policy.max_order_usd:.2f}",
                estimated_usd=estimated_usd,
                client_ip=client_ip,
            )

        if dry_run_requested or policy.execution_mode == "dry_run":
            return GuardEvaluation(
                outcome="dry_run",
                status_code=200,
                symbol=canon_sym,
                market=market_code,
                currency=currency,
                ref_price=ref_price,
                estimated_usd=estimated_usd,
                key_record=key_rec,
                checks=["trigger_dry_run:ok"],
            )

        must_hitl = (
            (not principal.has_scope("trade:execute"))
            or circuit_state == "HALF_OPEN"
            or policy.execution_mode == "hitl"
            or (
                policy.execution_mode == "auto_with_overflow_hitl"
                and estimated_usd > policy.hitl_threshold_usd
            )
        )
        if must_hitl:
            now = utc_now()
            prop = AiProposal(
                proposal_id=f"prop_{uuid.uuid4().hex[:12]}",
                ai_key_id=key_rec.key_id,
                key_name=key_rec.name,
                action_type="trigger",
                symbol=canon_sym,
                market=market_code,
                currency=currency,
                payload=dict(raw_payload, symbol=canon_sym, market=market_code),
                ref_price=ref_price,
                estimated_usd=estimated_usd,
                ai_reason=reason_clean or "Agent trigger proposal",
                confidence=confidence,
                status="PENDING",
                created_at=now,
                expires_at=now + timedelta(seconds=ttl_sec),
            )
            self._audit.create_proposal(prop)
            self._audit.log_event(
                actor_role=principal.role,
                action="trigger.propose",
                outcome="queued_hitl",
                ai_key_id=key_rec.key_id,
                key_prefix=key_rec.key_prefix,
                symbol=canon_sym,
                market=market_code,
                notional_usd=estimated_usd,
                reason_text=prop.ai_reason,
                related_id=prop.proposal_id,
                client_ip=client_ip,
            )
            self._emit("AI_PROPOSAL_PENDING", prop.model_dump(mode="json"))
            return GuardEvaluation(
                outcome="hitl",
                status_code=202,
                symbol=canon_sym,
                market=market_code,
                currency=currency,
                ref_price=ref_price,
                estimated_usd=estimated_usd,
                proposal=prop,
                key_record=key_rec,
            )

        return GuardEvaluation(
            outcome="allow",
            status_code=200,
            symbol=canon_sym,
            market=market_code,
            currency=currency,
            ref_price=ref_price,
            estimated_usd=estimated_usd,
            key_record=key_rec,
        )

    def check_trigger_execution(
        self,
        trigger: Any,
        *,
        portfolio: Optional[Portfolio] = None,
        quote: Optional[Quote] = None,
        fx_fn: Optional[Callable[[str], float]] = None,
    ) -> Optional[str]:
        """Fire-time secondary risk gate for armed AI triggers.

        Returns None if execution is permitted, else a human-readable block reason.
        """
        if getattr(trigger, "source", "human") != "ai":
            return None
        key_id = getattr(trigger, "ai_key_id", None)
        with self._lock:
            if self._config.kill_switch_active:
                return f"Blocked at fire time: AI kill switch active ({self._config.kill_switch_reason or 'stop'})"
            if self._config.circuit_state == "OPEN":
                return f"Blocked at fire time: AI circuit breaker OPEN ({self._config.circuit_reason or 'tripped'})"
        key_rec = self._keys.get_key(key_id or "")
        if key_rec is None or key_rec.status != "active":
            return "Blocked at fire time: Agent API key revoked or paused"
        if key_rec.expires_at is not None and key_rec.expires_at <= utc_now():
            return "Blocked at fire time: Agent API key expired"

        # Check remaining daily volume budget at fire time
        ref = resolve_symbol(trigger.symbol)
        currency = ref.market.currency if ref else "USD"
        usd_rate = self._usd_per_unit(portfolio, currency, fx_fn)
        price_guess = float(
            trigger.limit_price
            or (quote.last if quote and quote.last > 0 else 0.0)
            or trigger.threshold
        )
        if trigger.quantity_mode == "fixed":
            est_usd = float(trigger.quantity_value) * price_guess * usd_rate
        else:
            est_usd = float(portfolio.total_equity if portfolio else 0.0) * (
                float(trigger.quantity_value) / 100.0
            )
        _, daily_vol, _ = self._audit.get_daily_usage(key_rec.key_id)
        if (daily_vol + est_usd) > key_rec.policy.max_daily_volume_usd:
            return (
                f"Blocked at fire time: daily AI volume cap "
                f"${key_rec.policy.max_daily_volume_usd:.2f} exceeded"
            )
        return None

    def validate_proposal_for_approval(
        self,
        proposal: AiProposal,
        current_quote: Optional[Quote],
        *,
        force_ignore_drift: bool = False,
    ) -> tuple[bool, int, Optional[str], float]:
        """Validate HITL proposal freshness and price drift prior to owner execution."""
        if proposal.status != "PENDING":
            return False, 409, f"Proposal is already {proposal.status}", 0.0
        now = utc_now()
        exp = proposal.expires_at
        if exp <= now:
            self._audit.resolve_proposal(
                proposal.proposal_id,
                status="EXPIRED",
                resolved_by="system",
                resolution_note="Expired at approval time",
            )
            return False, 409, "Proposal has expired", 0.0

        drift_pct = 0.0
        if current_quote is not None and proposal.ref_price > 0:
            live_price = float(
                current_quote.last
                if current_quote.last and current_quote.last > 0
                else current_quote.mid_price
            )
            if live_price > 0:
                drift_pct = abs(live_price - proposal.ref_price) / proposal.ref_price * 100.0
                with self._lock:
                    max_drift = self._config.max_price_drift_pct
                if not force_ignore_drift and drift_pct > max_drift:
                    return (
                        False,
                        409,
                        (
                            f"Price drifted {drift_pct:.2f}% (ref {proposal.ref_price:g} -> "
                            f"live {live_price:g}, limit {max_drift:.2f}%); "
                            "pass force_ignore_drift=true to execute anyway"
                        ),
                        drift_pct,
                    )
        return True, 200, None, drift_pct
