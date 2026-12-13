"""
Domain models and request/response contracts for the AI Control Plane & Scoped API Keys.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, FrozenSet, List, Literal, Optional, Set
from pydantic import BaseModel, Field, field_validator

from app.models.trading import utc_now

AuthRole = Literal["owner", "agent"]
AgentScope = Literal["market:read", "portfolio:read", "trade:propose", "trade:execute"]
ALL_AGENT_SCOPES: FrozenSet[str] = frozenset(
    {"market:read", "portfolio:read", "trade:propose", "trade:execute"}
)

ExecutionMode = Literal["dry_run", "hitl", "auto_with_overflow_hitl", "auto_strict"]
CircuitState = Literal["CLOSED", "OPEN", "HALF_OPEN"]
ProposalStatus = Literal["PENDING", "EXECUTING", "EXECUTED", "REJECTED", "EXPIRED"]
KeyStatus = Literal["active", "paused", "revoked"]


class AuthPrincipal(BaseModel):
    """Resolved authenticated caller identity attached to FastAPI route handlers."""

    role: AuthRole
    auth_via: Literal[
        "admin_token",
        "session_cookie",
        "session_header",
        "agent_key",
        "ws_query",
        "ws_frame",
    ]
    key_id: Optional[str] = None
    key_name: Optional[str] = None
    scopes: Set[str] = Field(default_factory=set)

    def has_scope(self, scope: str) -> bool:
        if self.role == "owner":
            return True
        if scope == "trade:propose" and "trade:execute" in self.scopes:
            return True
        return scope in self.scopes


class AiKeyPolicy(BaseModel):
    """Per-key deterministic trading and rate guardrails."""

    execution_mode: ExecutionMode = "hitl"
    allowed_markets: List[str] = Field(default_factory=lambda: ["US", "CRYPTO"])
    allowed_symbols: List[str] = Field(default_factory=list)
    blocked_symbols: List[str] = Field(default_factory=list)
    allow_short_sell: bool = False
    allow_margin: bool = False
    allow_triggers: bool = True
    require_reason: bool = True
    max_order_usd: float = Field(default=1000.0, ge=0.0, le=10_000_000.0)
    hitl_threshold_usd: float = Field(default=500.0, ge=0.0, le=10_000_000.0)
    max_daily_volume_usd: float = Field(default=5000.0, ge=0.0, le=100_000_000.0)
    max_position_pct: float = Field(default=0.20, gt=0.0, le=1.0)
    max_open_triggers: int = Field(default=10, ge=0, le=200)
    max_orders_per_hour: int = Field(default=20, ge=0, le=1000)
    cooldown_seconds: int = Field(default=5, ge=0, le=86400)

    @field_validator("allowed_markets", mode="before")
    @classmethod
    def _norm_markets(cls, v: Any) -> List[str]:
        if not v:
            return []
        return sorted({str(m).strip().upper() for m in v if str(m).strip()})

    @field_validator("allowed_symbols", "blocked_symbols", mode="before")
    @classmethod
    def _norm_symbols(cls, v: Any) -> List[str]:
        if not v:
            return []
        return sorted({str(s).strip().upper() for s in v if str(s).strip()})


class AiGlobalControlConfig(BaseModel):
    """System-wide AI control plane switches and circuit-breaker config."""

    kill_switch_active: bool = False
    kill_switch_reason: Optional[str] = None
    kill_switch_updated_at: Optional[datetime] = None
    max_daily_drawdown_pct: float = Field(default=5.0, ge=0.1, le=100.0)
    max_consecutive_rejections: int = Field(default=5, ge=1, le=100)
    circuit_state: CircuitState = "CLOSED"
    circuit_opened_at: Optional[datetime] = None
    circuit_reason: Optional[str] = None
    consecutive_rejections: int = Field(default=0, ge=0)
    day_anchor_utc: Optional[str] = None
    day_start_equity: Optional[float] = None
    proposal_ttl_seconds: int = Field(default=300, ge=30, le=86400)
    max_price_drift_pct: float = Field(default=2.0, ge=0.05, le=50.0)


class AiKeyRecord(BaseModel):
    """Persisted Scoped Agent API key record (never return key_hash in API)."""

    key_id: str
    key_prefix: str
    key_hash: str
    name: str
    description: str = ""
    scopes: List[AgentScope] = Field(
        default_factory=lambda: ["market:read", "portfolio:read", "trade:propose"]
    )
    policy: AiKeyPolicy = Field(default_factory=AiKeyPolicy)
    status: KeyStatus = "active"
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)
    expires_at: Optional[datetime] = None
    last_used_at: Optional[datetime] = None
    last_used_ip: Optional[str] = None

    def to_summary(
        self,
        daily_orders: int = 0,
        daily_volume_usd: float = 0.0,
    ) -> "AiKeySummary":
        return AiKeySummary(
            key_id=self.key_id,
            key_prefix=self.key_prefix,
            name=self.name,
            description=self.description,
            scopes=list(self.scopes),
            policy=self.policy,
            status=self.status,
            created_at=self.created_at,
            updated_at=self.updated_at,
            expires_at=self.expires_at,
            last_used_at=self.last_used_at,
            last_used_ip=self.last_used_ip,
            daily_orders=daily_orders,
            daily_volume_usd=round(daily_volume_usd, 2),
        )


class AiKeySummary(BaseModel):
    """API-safe summary returned by /api/ai/keys."""

    key_id: str
    key_prefix: str
    name: str
    description: str = ""
    scopes: List[AgentScope]
    policy: AiKeyPolicy
    status: KeyStatus
    created_at: datetime
    updated_at: datetime
    expires_at: Optional[datetime] = None
    last_used_at: Optional[datetime] = None
    last_used_ip: Optional[str] = None
    daily_orders: int = 0
    daily_volume_usd: float = 0.0


class AiProposal(BaseModel):
    """HITL pending or resolved AI order/trigger proposal."""

    proposal_id: str
    ai_key_id: str
    key_name: str
    action_type: Literal["order", "trigger"]
    symbol: str
    market: str
    currency: str
    payload: Dict[str, Any]
    ref_price: float
    quote_ref_price: Optional[float] = None
    estimated_usd: float
    ai_reason: str
    confidence: Optional[float] = None
    status: ProposalStatus = "PENDING"
    created_at: datetime = Field(default_factory=utc_now)
    expires_at: datetime
    resolved_at: Optional[datetime] = None
    resolved_by: Optional[str] = None
    resolution_note: Optional[str] = None
    result_order_id: Optional[str] = None


class AiAuditEvent(BaseModel):
    """Immutable append-only AI request / execution audit event."""

    id: str
    created_at: datetime
    actor_role: str
    ai_key_id: Optional[str] = None
    key_prefix: Optional[str] = None
    action: str
    symbol: Optional[str] = None
    market: Optional[str] = None
    notional_usd: Optional[float] = None
    outcome: Literal["allowed", "queued_hitl", "dry_run", "blocked", "error"]
    block_code: Optional[str] = None
    reason_text: Optional[str] = None
    related_id: Optional[str] = None
    client_ip: Optional[str] = None
    latency_ms: int = 0


class AiAttributionBucket(BaseModel):
    label: str
    key_id: Optional[str] = None
    orders_count: int = 0
    volume_usd: float = 0.0
    realized_pnl_usd: float = 0.0


class AiAttributionSummary(BaseModel):
    human: AiAttributionBucket
    ai_total: AiAttributionBucket
    by_key: List[AiAttributionBucket] = Field(default_factory=list)


class AiKeyCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=240)
    scopes: List[AgentScope] = Field(
        default_factory=lambda: ["market:read", "portfolio:read", "trade:propose"]
    )
    policy: AiKeyPolicy = Field(default_factory=AiKeyPolicy)
    expires_in_days: Optional[int] = Field(default=None, ge=1, le=3650)

    @field_validator("scopes")
    @classmethod
    def _non_empty_scopes(cls, v: List[AgentScope]) -> List[AgentScope]:
        deduped = list(dict.fromkeys(v))
        if not deduped:
            raise ValueError("At least one scope is required")
        return deduped


class AiKeyPatchRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    description: Optional[str] = Field(default=None, max_length=240)
    scopes: Optional[List[AgentScope]] = None
    policy: Optional[AiKeyPolicy] = None
    status: Optional[Literal["active", "paused"]] = None


class AiGlobalPolicyPatchRequest(BaseModel):
    max_daily_drawdown_pct: Optional[float] = Field(default=None, ge=0.1, le=100.0)
    max_consecutive_rejections: Optional[int] = Field(default=None, ge=1, le=100)
    proposal_ttl_seconds: Optional[int] = Field(default=None, ge=30, le=86400)
    max_price_drift_pct: Optional[float] = Field(default=None, ge=0.05, le=50.0)


class KillSwitchRequest(BaseModel):
    active: bool
    reason: Optional[str] = Field(default=None, max_length=240)
    cancel_open_ai_orders: bool = False
    cancel_armed_ai_triggers: bool = False


class CircuitResetRequest(BaseModel):
    target_state: Literal["CLOSED", "HALF_OPEN"] = "CLOSED"
    note: Optional[str] = Field(default=None, max_length=240)


class ProposalApproveRequest(BaseModel):
    force_ignore_drift: bool = False
    note: Optional[str] = Field(default=None, max_length=240)


class ProposalRejectRequest(BaseModel):
    reason: Optional[str] = Field(default=None, max_length=240)
