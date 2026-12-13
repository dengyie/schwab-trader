export type AgentScope = 'market:read' | 'portfolio:read' | 'trade:propose' | 'trade:execute';
export type ExecutionMode = 'dry_run' | 'hitl' | 'auto_with_overflow_hitl' | 'auto_strict';
export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type ProposalStatus = 'PENDING' | 'EXECUTING' | 'EXECUTED' | 'REJECTED' | 'EXPIRED';
export type KeyStatus = 'active' | 'paused' | 'revoked';

export interface AiKeyPolicy {
  execution_mode: ExecutionMode;
  allowed_markets: string[];
  allowed_symbols: string[];
  blocked_symbols: string[];
  allow_short_sell: boolean;
  allow_margin: boolean;
  allow_triggers: boolean;
  require_reason: boolean;
  max_order_usd: number;
  hitl_threshold_usd: number;
  max_daily_volume_usd: number;
  max_position_pct: number;
  max_open_triggers: number;
  max_orders_per_hour: number;
  cooldown_seconds: number;
}

export interface AiKeySummary {
  key_id: string;
  key_prefix: string;
  name: string;
  description: string;
  scopes: AgentScope[];
  policy: AiKeyPolicy;
  status: KeyStatus;
  created_at: string;
  updated_at: string;
  expires_at?: string | null;
  last_used_at?: string | null;
  last_used_ip?: string | null;
  daily_orders: number;
  daily_volume_usd: number;
}

export interface AiKeyCreateRequest {
  name: string;
  description?: string;
  scopes: AgentScope[];
  policy?: Partial<AiKeyPolicy>;
  expires_in_days?: number | null;
}

export interface AiKeyCreateResponse {
  key: AiKeySummary;
  raw_key: string;
}

export interface AiKeyPatchRequest {
  name?: string;
  description?: string;
  scopes?: AgentScope[];
  policy?: AiKeyPolicy;
  status?: 'active' | 'paused';
}

export interface AiGlobalControlConfig {
  kill_switch_active: boolean;
  kill_switch_reason?: string | null;
  kill_switch_updated_at?: string | null;
  max_daily_drawdown_pct: number;
  max_consecutive_rejections: number;
  circuit_state: CircuitState;
  circuit_opened_at?: string | null;
  circuit_reason?: string | null;
  consecutive_rejections: number;
  day_anchor_utc?: string | null;
  day_start_equity?: number | null;
  proposal_ttl_seconds: number;
  max_price_drift_pct: number;
}

export interface AiControlStatus {
  kill_switch_active: boolean;
  kill_switch_reason?: string | null;
  kill_switch_updated_at?: string | null;
  circuit_state: CircuitState;
  circuit_reason?: string | null;
  circuit_opened_at?: string | null;
  consecutive_rejections: number;
  day_start_equity?: number | null;
  pending_proposals: number;
  daily_ai_volume_usd: number;
  keys_total: number;
  keys_active: number;
  policy: AiGlobalControlConfig;
}

export interface AiProposal {
  proposal_id: string;
  ai_key_id: string;
  key_name: string;
  action_type: 'order' | 'trigger';
  symbol: string;
  market: string;
  currency: string;
  payload: Record<string, unknown>;
  ref_price: number;
  estimated_usd: number;
  ai_reason: string;
  confidence?: number | null;
  status: ProposalStatus;
  created_at: string;
  expires_at: string;
  resolved_at?: string | null;
  resolved_by?: string | null;
  resolution_note?: string | null;
  result_order_id?: string | null;
}

export interface AiAuditEvent {
  id: string;
  created_at: string;
  actor_role: string;
  ai_key_id?: string | null;
  key_prefix?: string | null;
  action: string;
  symbol?: string | null;
  market?: string | null;
  notional_usd?: number | null;
  outcome: 'allowed' | 'queued_hitl' | 'dry_run' | 'blocked' | 'error';
  block_code?: string | null;
  reason_text?: string | null;
  related_id?: string | null;
  client_ip?: string | null;
  latency_ms: number;
}

export interface AiAttributionBucket {
  label: string;
  key_id?: string | null;
  orders_count: number;
  volume_usd: number;
  realized_pnl_usd: number;
}

export interface AiAttributionSummary {
  human: AiAttributionBucket;
  ai_total: AiAttributionBucket;
  by_key: AiAttributionBucket[];
}

export interface AiAuditResponse {
  items: AiAuditEvent[];
  stats: AiAttributionSummary;
}
