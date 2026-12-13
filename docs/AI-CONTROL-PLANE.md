# Schwab & Alpaca Trader Hub · AI 管控系统与 Scoped API Key 架构开发文档

> 本文档为 `schwab-trader` **AI 管控平面（AI Control Plane）** 的架构规格与落地说明，基于现网主线构建，旨在安全接入外部 AI Agent / MCP Client 与策略自动化客户端。
> **实现状态（2026-12-12）**：**Phase 1 + Phase 2 + Phase 3 已全量落地并通过全栈回归**（Scoped `stk_agent_...` Key、HMAC-SHA256 哈希、SQLite WAL 审计与归因、7 层 FX 统一 USD 风控护栏、Kill Switch、三态熔断、HITL 提案队列、Trigger 创建/触发二次检验、`backend/app/mcp_server.py` 与 Desktop/Mobile `/ai` 管控中心）。Phase 4（南向 `MangoApi` Copilot）保留按需扩展。
> 上行总纲见 [`docs/DEVELOPMENT.md`](./DEVELOPMENT.md)。

---

## 1. 设计目标与开源最佳实践映射

### 1.1 解决的核心问题

当前 [backend/app/core/auth.py](../backend/app/core/auth.py) 采用**全权二值门禁**（`ADMIN_TOKEN` / `st_session` Cookie 通过即拥有全部权限，包括直接下满仓订单、创建持久化触发器甚至调用 `POST /api/portfolio/reset` 清空账户）。若直接将管理员凭据交给外部 AI Agent、MCP Client 或自动化策略脚本，会出现以下系统性风险：

1. **权限失控**：模型幻觉、Prompt 注入或重试死循环可直接打满保证金或重置账本。
2. **多币种敞口失真**：平台支持 `US`（USD）、`HK`（HKD）、`JP`（JPY）、`CN`（CNY）与 `CRYPTO`（USD），缺乏按实时汇率统一换算 USD 的硬限额，会导致 `10,000 JPY` 与 `10,000 USD` 无法统一管控。
3. **无人工介入缓冲（HITL）**：高风险或超额决策要么直接错单执行，要么直接丢弃，缺乏「待审批提案队列」。
4. **缺少行为溯源与急停手段**：现有 `VirtualMatchingEngine` / `AlpacaPaperBroker` 不区分人工单与 AI 单，也无法在行情异常或模型失常时「一键冻结 AI 写入并撤回 AI 挂单」。

### 1.2 双重 API Key 模型的严格解耦

为避免把「给外部 AI 调用本系统的钥匙」与「本系统调上游 LLM 网关的钥匙」混为一谈，系统显式拆分为两条完全隔离的密钥平面：

| 维度 | **北向 · AI 管控系统 API Key (`AgentKey`)** | **南向 · 上游 AI 推理网关 Key (`AI_GATEWAY_API_KEY`)** |
| :--- | :--- | :--- |
| **定位** | 由 `schwab-trader` **签发并管控**，授予外部 Agent / MCP / 内部策略引擎调用交易与行情能力 | 由外部 AI 网关（如自建 `MangoApi` / `LiteLLM` / OpenAI 兼容网关）提供，供 `schwab-trader` 内部 Copilot 调 LLM 推理 |
| **凭据格式** | `stk_agent_<8位前缀>.<32字节随机secret>`（仅创建时明文展示一次，落盘存 `HMAC-SHA256` 哈希） | 标准 `sk-...`（仅通过后端 `/etc/schwab-trader.env` 注入，前端永不持有、永不回显） |
| **核心管控手段** | Scopes 分权、市场/标的白名单、FX 统一 USD 单笔/日额度、RPM 限流、Dry-Run/HITL/Auto 模式、Kill Switch、回撤熔断 | 模型白名单、单次请求超时（`25s`）、调用冷却 TTL、Prompt 上下文只读隔离、预算封顶由上游网关控制 |

### 1.3 GitHub 开源与社区成熟方案借鉴

| 借鉴来源 | 吸收机制 | 在 `schwab-trader` 的落地形态 |
| :--- | :--- | :--- |
| **AgentGateway** (Solo.io / AAIF) & **LiteLLM** | 虚拟 Key 分权 + 滚动预算配额 + Provider 密钥隔离 | `stk_agent_...` 虚拟 Key 绑定独立策略 `AiKeyPolicy`，支持 TTL、单笔/日交易额配额、吊销，永不暴露 `ADMIN_TOKEN` / `ALPACA_API_*` |
| **AgentGate** (monteslu) | 读放行 + 写操作人工审批队列（HITL） | `GET /api/market/*` 放行；写操作支持 `dry_run` / `hitl` / `auto_with_overflow_hitl` 三模式，超限或敏感指令转入待批队列 |
| **TradingAgents** & **AI-Trader** (HKUDS) | 研究分析与确定性执行硬隔离 | AI 只提交带 `ai_reason`、`confidence`、`thesis` 的结构化提案；风控边界完全由纯 Python `AiRiskGuard` 算术把守 |
| **alpaca-mcp-server** | 标准化 LLM Tool 接口 | 复用现有 `ModelFeatureExporter`（`model_exporter.py`），通过 MCP (`stdio` / SSE) 暴露标准化只读工具与受控提案工具 |
| **NautilusTrader** & **Freqtrade** | 带外 Kill Switch + 三态熔断 + 追加写审计日志 | 顶部栏一键 `AI Kill Switch`；`Closed / Open / Half-Open` 回撤与连续失败熔断器；`SQLite (WAL)` 全链路追加审计与归因 |

---

## 2. 总体架构与请求数据流

```text
  [ 外部 Agent / 脚本 / MCP Client ]              [ 操盘手浏览器 (Desktop + Mobile UI) ]
       │ Header: X-AI-Key / X-Auth-Token               │ Cookie: st_session (Owner)
       ▼                                               ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Layer 1 · Auth & Principal Resolver (auth.py + ai_auth.py)                 │
│   • Owner Principal: role="owner", scopes={"*"}                             │
│   • Agent Principal: role="agent", key_id, policy, scopes, execution_mode   │
│   • 暴力探测共用 auth.py 按 CF-Connecting-IP 滑窗 429 限流                   │
└──────────────┬───────────────────────────────────────────┬──────────────────┘
               │ (AI 读/写/提案请求)                       │ (Owner 管理/审批/急停)
               ▼                                           ▼
┌─────────────────────────────────────────┐     ┌─────────────────────────────┐
│  Layer 2 · AI Risk Guard (ai_guard.py)  │◄────┤ 全局 Kill Switch + 熔断状态 │
│   1. Scope 与 Owner 禁区检查            │     └─────────────────────────────┘
│      (禁止 /portfolio/reset 与 /ai/*)   │
│   2. Global & Per-Key Kill Switch 检查  │
│   3. 熔断状态检查 (CLOSED/OPEN/HALF)    │
│   4. 市场/标的白名单 + 理由必填检查      │
│   5. 限频检查 (RPM / Cooldown)          │
│   6. FxService.usd_per_unit 折算 USD    │
│      校验单笔/日累计/单仓占比/卖空约束   │
│   7. 路由决策:                           │
│      • dry_run -> 返回模拟试算不落地    │
│      • hitl    -> 创建 Proposal 待批 ────┼───► WS `AI_PROPOSAL_PENDING`
│      • auto    -> 透传提交并打 AI 标签  │
└──────────────┬──────────────────────────┘
               │ (client_order_id 幂等单飞)
               ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Layer 3 · Execution & Audit                                                │
│   • MarketRouterBroker (US AlpacaPaper / 虚拟盘 HK·JP·CN·CRYPTO)            │
│   • TriggerService (创建校验 + 触发时刻二次复核 ai_guard)                    │
│   • AiAuditStore (SQLite WAL: 请求审计 / Proposal 状态 / AI 成交绩效归因)   │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 身份模型与 Scoped API Key 规范

### 3.1 密钥格式与存储安全

遵循本项目既有安全标准及姊妹项目 `2fa-hub` 经验：

- **生成格式**：
  ```text
  stk_agent_<8位hex前缀>.<32字节url-safe随机串>
  示例: stk_agent_9f2a1c4b.k8QpR3mX9z...
  ```
- **哈希校验**：
  - 使用应用级服务端盐（优先读取环境变量 `AI_KEY_PEPPER`，未设则退化为 `HMAC-SHA256(key=ADMIN_TOKEN.encode(), msg=raw_key.encode())`——保证无环境变量额外负担即可防止离线彩虹表攻击；若 `ADMIN_TOKEN` 变更导致旧 key 失效需在运维文档提示或单独配置固定 `AI_KEY_PEPPER`）。
  - 持久化文件 `STATE_DIR/ai_keys.json`（使用现有 `JsonStateStore` 原子写）**绝不保存明文 Key**，仅存储：
    - `key_id`（UUID）
    - `key_prefix`（如 `stk_agent_9f2a1c4b`，用于 UI 脱敏展示）
    - `key_hash`（Hex 摘要）
    - `name` / `description` / `scopes` / `execution_mode` / `policy` / `status` / `created_at` / `expires_at` / `last_used_at` / `last_used_ip`

### 3.2 `AuthPrincipal` 鉴权重构（`backend/app/core/auth.py`）

保留现有所有客户端兼容行为，将 `require_auth` 升级为可注入主体对象，同时不破坏原有不读取返回值的路由声明：

```python
from typing import Literal, Optional, Set
from pydantic import BaseModel, Field

AuthRole = Literal["owner", "agent"]

ALL_AGENT_SCOPES = {
    "market:read",      # 行情 / K线 / 盘口 / 指数 / model-context
    "portfolio:read",   # 持仓 / 订单 / 触发器列表 / 净值曲线
    "trade:propose",    # 仅允许提交人工审批提案或 dry_run
    "trade:execute",    # 允许在风控限额内直接下单/撤单/创建触发器
}

class AuthPrincipal(BaseModel):
    role: AuthRole
    auth_via: Literal["admin_token", "session_cookie", "session_header", "agent_key", "ws_query", "ws_frame"]
    key_id: Optional[str] = None
    key_name: Optional[str] = None
    scopes: Set[str] = Field(default_factory=set)

    def has_scope(self, scope: str) -> bool:
        if self.role == "owner":
            return True
        return scope in self.scopes
```

**鉴权解析优先级与防爆破**：
1. 读取 `X-AI-Key` 请求头；若缺省，检查 `X-Auth-Token` 或 `Authorization: Bearer ...` 是否以 `stk_agent_` 开头。
2. 若命中 `st_session` Cookie 或 `ADMIN_TOKEN` / 会话 Token → 返回 `AuthPrincipal(role="owner", scopes={"*"})`。
3. 若识别为 Agent Key 格式 → 按 `_client_ip(request)` 共用现有 `AUTH_FAIL_WINDOW=60s / AUTH_FAIL_LIMIT=8` 限流；校验通过则更新内存 `last_used_at`（异步节流落盘，避免每次 GET 请求触发磁盘写），失败记入 `_record_auth_failure(ip)` 返回 `401`。
4. 若 Key 已过期、状态为 `revoked` 或 `disabled` → 返回 `403 Forbidden`（带明确 `detail`，同时记审计失败事件）。

**权限依赖工厂与硬禁区**：
- `require_auth(request, ...)` → 返回 `AuthPrincipal`（任意合法 `owner` 或 `agent` 可过基础门禁）。
- `require_owner(principal = Depends(require_auth))` → 强制 `principal.role == "owner"`，否则 `403`。
  - **强制 `owner` 独占端点**：`POST /api/portfolio/reset`、全部 `/api/ai/keys*`、`/api/ai/policy*`、`/api/ai/kill-switch`、`/api/ai/circuit-breaker/reset`、`/api/ai/proposals/{id}/approve|reject`。
- `require_scope(scope: str)` → 要求 `principal.has_scope(scope)`，否则 `403`。
  - `/api/market/*` 需 `market:read`
  - `GET /api/portfolio`, `GET /api/portfolio/history`, `GET /api/orders`, `GET /api/triggers` 需 `portfolio:read`
  - `POST /api/orders`, `DELETE /api/orders/{id}`, `POST/PATCH/DELETE /api/triggers*` 需 `trade:propose` 或 `trade:execute`（且再经 `AiRiskGuard` 决定是否直放/转 HITL/拒绝）。

**WebSocket (`/ws`) 适配（[main.py](../backend/app/main.py#L479-L512)）**：
- `/ws` 握手帧 `{"action": "AUTH", "token": "..."}` 同时校验 `ai_auth.verify_agent_key(token)`（要求至少具备 `market:read`）。
- 若 Socket 以 `agent` 身份认证：允许 `SUBSCRIBE`/`UNSUBSCRIBE`/`PING` 并接收 `QUOTE_UPDATE`/`BAR_UPDATE`/`DEPTH_UPDATE`/`TRADE_UPDATE`；仅当具有 `portfolio:read` 时推送 `PORTFOLIO_SNAPSHOT`/`ORDER_FILLED`/`TRIGGER_FIRED`（否则跳过私有账户推送）；`SUBMIT_ORDER` 帧维持现有下线拒绝（`ORDER_ERROR`）。

---

## 4. 策略配置与确定性风控护栏 (`ai_guard.py`)

### 4.1 策略模型（Global 默认约束 + Per-Key 覆盖）

```python
ExecutionMode = Literal["dry_run", "hitl", "auto_with_overflow_hitl", "auto_strict"]

class AiKeyPolicy(BaseModel):
    execution_mode: ExecutionMode = "hitl"
    allowed_markets: List[str] = Field(default_factory=lambda: ["US", "CRYPTO"])
    allowed_symbols: List[str] = Field(default_factory=list)   # 空列表表示该市场下全目录允许
    blocked_symbols: List[str] = Field(default_factory=list)   # 黑名单优先级高于白名单
    allow_short_sell: bool = False
    allow_margin: bool = False                                 # False 时购入总额不得超 cash_available
    allow_triggers: bool = True                                # 是否允许创建服务端价格触发器
    require_reason: bool = True                                # 下单/触发器必须提供非空 ai_reason
    max_order_usd: float = 1000.0                              # 单笔最大名义 USD
    hitl_threshold_usd: float = 500.0                          # auto_with_overflow_hitl 模式下超过此额转待批
    max_daily_volume_usd: float = 5000.0                       # UTC/当日累计 AI 下单名义总额上限
    max_position_pct: float = 0.20                             # 单一标的目标仓位占 total_equity 上限 (20%)
    max_open_triggers: int = 10                                # 该 Key 活跃未终态触发器上限
    max_orders_per_hour: int = 20                              # 防脚本失控频次上限
    cooldown_seconds: int = 5                                  # 同一标的连续 AI 写入冷却秒数
```

```python
class AiGlobalControlConfig(BaseModel):
    kill_switch_active: bool = False
    kill_switch_reason: Optional[str] = None
    kill_switch_updated_at: Optional[datetime] = None
    max_daily_drawdown_pct: float = 5.0                        # 触发熔断的当日账户/AI 回撤百分比
    max_consecutive_rejections: int = 5                        # 连续被护栏/券商拒单次数阈值
    circuit_state: Literal["CLOSED", "OPEN", "HALF_OPEN"] = "CLOSED"
    circuit_opened_at: Optional[datetime] = None
    circuit_reason: Optional[str] = None
    proposal_ttl_seconds: int = 300                            # HITL 提案默认有效期
    max_price_drift_pct: float = 2.0                           # 人工点击批准时现价相对提案价最大允许漂移
```

### 4.2 七层确定性拦截流水线（`AiRiskGuard.evaluate_order`）

任何来自 `principal.role == "agent"` 的下单（`POST /api/orders`）、触发器写入（`POST /api/triggers`）或明确调用提案端点，按严格顺序通过以下校验：

1. **Kill Switch Gate**：`global.kill_switch_active` 或 `key.status != "active"` → 立即返回 `423 Locked`（`code="AI_KILL_SWITCH_ACTIVE"`）。
2. **Circuit Breaker Gate**：
   - `circuit_state == "OPEN"` → 立即拒绝 `423 Locked`（`code="AI_CIRCUIT_OPEN"`）；
   - `circuit_state == "HALF_OPEN"` → 仅放行 `dry_run` 或 `hitl` 提案，禁止 `auto` 自动成交。
   - 实时监测回撤：`equity_drawdown_pct = max(0, (day_start_equity - current_equity) / day_start_equity * 100)`，若 `>= max_daily_drawdown_pct` 则自动切换至 `OPEN` 并广播 `AI_CIRCUIT_OPENED`。
3. **Reason & Idempotency Gate**：
   - 若 `policy.require_reason` 且 `not req.ai_reason.strip()` → `400 Bad Request`（`code="AI_REASON_REQUIRED"`）。
   - 若 Agent 未传 `client_order_id`，自动要求或从 `(key_id, symbol, side, qty, price, time_bucket)` 校验必填 `client_order_id`（防止网络超时重试反复下单）。
4. **Domain & Allowlist Gate**（复用 [markets.py](../backend/app/core/markets.py) `resolve_symbol` 与 `validate_order`）：
   - 先做标准市场规则校验（整手 `lot_size`、最小跳动 `tick_size`、CN `T+1` 与涨跌停、CRYPTO 拒绝交叉币对）。
   - 确认 `market_code in policy.allowed_markets`、不在 `policy.blocked_symbols`、且（若白名单非空）在 `policy.allowed_symbols`。
5. **Rate & Cooldown Gate**：
   - 检查该 `key_id` 近 `3600s` 成交/提交笔数 `< policy.max_orders_per_hour`，同标的距上次 AI 操作间隔 `>= policy.cooldown_seconds`。
6. **FX Normalized Exposure & Capital Gate（核心算术）**：
   - 参考价 `ref_price`：限价单取 `req.price`（触发器限价取 `limit_price`，市价单/市价触发器取 `quote.ask`（买）/ `quote.bid`（卖）回退 `quote.last` 或 `threshold`；若全无有效报价拒绝执行，绝不按 `0` 放行）。
   - 名义美元金额：
     $$\text{order\_usd} = \text{quantity} \times \text{ref\_price} \times \text{fx\_service.usd\_per\_unit}(\text{currency})$$
   - 检查：
     - `order_usd <= policy.max_order_usd`（若为 `auto_strict` 超出直接 `403`；若 `hitl` / `auto_with_overflow_hitl` 可选择转 HITL 队列，或由硬顶 `hard_ceiling_usd` 截断）。
     - `daily_ai_volume_usd + order_usd <= policy.max_daily_volume_usd`。
     - 买入且 `not policy.allow_margin`：`order_usd <= portfolio.cash`（不越界用保证金）。
     - 买入持仓集中度：`(current_pos_usd + order_usd) / max(1.0, portfolio.total_equity) <= policy.max_position_pct`。
     - 卖出且 `not policy.allow_short_sell`：`quantity <= held_position_qty`。
7. **Execution Mode 路由**：
   - 优先级检查请求头 `X-Dry-Run: true` 或 `policy.execution_mode == "dry_run"` → 返回 HTTP `200` `{ "dry_run": true, "would_execute": ..., "estimated_usd": ..., "guard_checks": [...] }`，不调用 broker。
   - `policy.execution_mode == "hitl"` 或 (`policy.execution_mode == "auto_with_overflow_hitl"` 且 `order_usd > policy.hitl_threshold_usd`) → 写入 `AiProposalStore` 并返回 **HTTP `202 Accepted`** `{ "status": "pending_approval", "proposal": ... }`。
   - 否则放行至 `broker.submit_order(...)`，并给订单打上归因元数据（`source="ai"`, `ai_key_id`, `ai_reason`）。

### 4.3 `TriggerService` 联动双端防绕过

由于系统已在 [trigger_service.py](../backend/app/engine/trigger_service.py) 落地服务端触发器，必须封闭「AI 用 `POST /api/triggers` 建 50 个条件单绕过单日限额」的漏洞：

1. **创建时预检**：Agent 调 `POST /api/triggers` 时过 `AiRiskGuard.evaluate_trigger_create`（校验 `allowed_triggers`、活跃触发器数 `< max_open_triggers`、估算触发名义金额：若 `quantity_mode == "percent"`，按对应持仓市值或净值百分比估算 `order_usd`；若当前策略是 `hitl`，新建触发器同样进入 `AiProposal` 审批）。
2. **触发时刻二次复核（核心）**：在 `TriggerService` 触发回调执行 `broker.submit_order()` 前，若触发器 `ai_key_id` 非空，回调注入的 `guard_hook(trigger)` 二次检查：
   - 全局 `kill_switch_active` 是否已打开？
   - 该 `ai_key_id` 是否仍为 `active`？
   - `circuit_state` 是否已 `OPEN` 或 `daily_ai_volume_usd` 已耗尽？
   - 若任一条件不满足，**禁止下单**，将该触发器置为 `cancelled`（`status_reason="Blocked by AI Risk Guard at fire time"`）并写入审计日志 & WS 推送。

---

## 5. 人机协同提案队列 (HITL) 与 Kill Switch

### 5.1 提案状态机 (`ai_proposals`)

```text
                (Owner Approve + 现价漂移<=max_price_drift_pct)
  [PENDING] ──────────────────────────────────────────────────► [EXECUTED] (附带 order_id/trigger_id)
      │
      ├── (Owner Reject / Kill Switch 打开) ──────────────────► [REJECTED]
      │
      └── (超过 expires_at 未处理 / 现价漂移超限失效) ────────► [EXPIRED]
```

**审批执行安全检查**（防止「昨天的 AI 买入提案，今天暴涨 20% 后人工误点成交」）：
- 在 `POST /api/ai/proposals/{proposal_id}/approve` 执行下单前：
  1. 检查 `utc_now() <= proposal.expires_at`，过期返回 `409 Conflict` 并标记 `EXPIRED`。
  2. 获取标的最新 `quote.last / mid_price`，若 `abs(current_price - proposal.ref_price) / proposal.ref_price * 100 > global_cfg.max_price_drift_pct`（除非请求带 `force_ignore_drift=true` 显式确认），返回 `409 Conflict` 提示当前价格已大幅偏离提案参考价。
  3. 用 `proposal_id` 作为派生幂等 `client_order_id`（`f"ai-prop-{proposal_id}"`），确保双击审批按钮不会下两笔单。

### 5.2 Kill Switch 语义

执行 `POST /api/ai/kill-switch`（body: `{ "active": true, "reason": "Manual emergency stop", "cancel_open_ai_orders": true, "cancel_armed_ai_triggers": true }`）：
1. 原子更新 `global_cfg.kill_switch_active = true` 并落盘。
2. 所有 `PENDING` 中的 `AiProposal` 自动标记为 `REJECTED`（`reason="Kill switch activated"`）。
3. 若参数开启，遍历 `broker.get_orders()` 中 `ai_key_id is not None` 且未终态挂单执行 `cancel_order`；遍历 `trigger_service.list_triggers()` 中 `ai_key_id is not None` 且非终态规则取消。
4. 立即广播 WebSocket 事件 `AI_KILL_SWITCH_CHANGED` 与 `AI_PROPOSAL_RESOLVED`。

---

## 6. 数据模型兼容扩展与 SQLite WAL 审计存储

### 6.1 现有模型向后兼容扩展

在 [backend/app/models/trading.py](../backend/app/models/trading.py)（`Order`、`Trade`）与 [trigger_service.py](../backend/app/engine/trigger_service.py)（`PriceTrigger`）追加可选字段，保证现有 `virtual_book.json` 与 `triggers.json` 零迁移成本直接加载：

```python
source: Literal["human", "ai"] = "human"
ai_key_id: Optional[str] = None
ai_proposal_id: Optional[str] = None
ai_reason: Optional[str] = None
```

- 注意 `AlpacaPaperBroker`：Alpaca 远端 API 订单对象本身没有自定义字段，但在 `MarketRouterBroker` 层可维护轻量映射表（`order_id -> {source, ai_key_id, ai_proposal_id, ai_reason}` 持久化在 `ai_control.db`），因此在 `list_orders()`（[routes.py](../backend/app/api/routes.py#L907-L925)）回显 `client_order_id` 的同一机制中可一并回填 US/Alpaca 订单的 AI 归因字段！

### 6.2 `STATE_DIR` 持久化布局与 Deploy 兼容性

利用现有 [.github/workflows/deploy.yml](../.github/workflows/deploy.yml#L179-L181) 中 `--exclude 'data'` 规则及 [state_store.py](../backend/app/engine/state_store.py) 的 `resolve_state_dir`，所有新增持久化文件统一存放在 `STATE_DIR`（线上为 `/opt/schwab-trader/backend/data/`），自动跨 CI 发布保留：

- `ai_keys.json`：作用域 API Key 元数据与 SHA-256/HMAC 哈希、策略 `policy`（使用 `JsonStateStore` 原子写 + 损坏隔离）。
- `ai_config.json`：全局 `AiGlobalControlConfig`（Kill Switch、熔断状态、全局默认限额、南向 Gateway 非密钥配置）。
- `ai_control.db`（**SQLite `journal_mode=WAL`, `synchronous=NORMAL`**）：专责高并发追加写记录与聚合查询：

```sql
CREATE TABLE IF NOT EXISTS ai_audit_events (
    id              TEXT PRIMARY KEY,
    created_at      TEXT NOT NULL,
    actor_role      TEXT NOT NULL,         -- 'owner' | 'agent' | 'system'
    ai_key_id       TEXT,
    key_prefix      TEXT,
    action          TEXT NOT NULL,         -- 'order.submit' | 'trigger.create' | 'proposal.approve' | 'kill_switch' ...
    symbol          TEXT,
    market          TEXT,
    notional_usd    REAL,
    outcome         TEXT NOT NULL,         -- 'allowed' | 'queued_hitl' | 'dry_run' | 'blocked' | 'error'
    block_code      TEXT,
    reason_text     TEXT,
    request_digest  TEXT,
    related_id      TEXT,                  -- order_id / trigger_id / proposal_id
    client_ip       TEXT,
    latency_ms      INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON ai_audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_key  ON ai_audit_events(ai_key_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_proposals (
    proposal_id     TEXT PRIMARY KEY,
    ai_key_id       TEXT NOT NULL,
    key_name        TEXT NOT NULL,
    action_type     TEXT NOT NULL,         -- 'order' | 'trigger'
    symbol          TEXT NOT NULL,
    market          TEXT NOT NULL,
    currency        TEXT NOT NULL,
    payload_json    TEXT NOT NULL,         -- 完整 OrderRequest / TriggerCreateRequest JSON
    ref_price       REAL NOT NULL,
    estimated_usd   REAL NOT NULL,
    ai_reason       TEXT NOT NULL,
    confidence      REAL,
    status          TEXT NOT NULL,         -- 'PENDING' | 'EXECUTED' | 'REJECTED' | 'EXPIRED'
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    resolved_at     TEXT,
    resolved_by     TEXT,
    resolution_note TEXT,
    result_order_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON ai_proposals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_daily_usage (
    date_utc        TEXT NOT NULL,         -- YYYY-MM-DD
    ai_key_id       TEXT NOT NULL,
    orders_count    INTEGER NOT NULL DEFAULT 0,
    volume_usd      REAL NOT NULL DEFAULT 0.0,
    reject_count    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (date_utc, ai_key_id)
);

CREATE TABLE IF NOT EXISTS ai_order_attributions (
    order_id        TEXT PRIMARY KEY,
    client_order_id TEXT,
    source          TEXT NOT NULL,         -- 'ai' | 'human'
    ai_key_id       TEXT,
    proposal_id     TEXT,
    ai_reason       TEXT,
    symbol          TEXT NOT NULL,
    market          TEXT NOT NULL,
    side            TEXT NOT NULL,
    notional_usd    REAL DEFAULT 0.0,
    realized_pnl_usd REAL DEFAULT 0.0,
    created_at      TEXT NOT NULL
);
```

- **单测隔离**：当 `STATE_DIR=off` 时（CI 与本地离线 `pytest` 默认设置），`ai_control.db` 使用 `:memory:`（同连接锁）且 JSON store 为内存模式，确保测试 100% 幂等无外部残留。

---

## 7. API 端点、MCP 工具与 WebSocket 契约

### 7.1 新增 REST 端点清单（前缀 `/api/ai`）

#### Owner 独占管理端点（`Depends(require_owner)`）

| 方法与路径 | 说明 | 核心请求/响应字段 |
| :--- | :--- | :--- |
| `GET /api/ai/status` | 总览管控态：Kill Switch、熔断状态、待审批数量、今日 AI 成交额与各 Key 统计、Copilot 配置就绪态 | `{ kill_switch, circuit_state, pending_proposals, daily_ai_volume_usd, copilot_configured, keys_active }` |
| `GET /api/ai/keys` | 列出全部 Agent Keys（**绝不回显明文与 hash**，只返回 `key_prefix`、策略 `policy` 与累计用量） | `AiKeySummary[]` |
| `POST /api/ai/keys` | 创建新 Agent Key（`201 Created`），**仅此一次返回明文 `raw_key`** | Req: `{ name, scopes, execution_mode, policy, expires_in_days? }`；Resp: `{ key, raw_key }` |
| `PATCH /api/ai/keys/{key_id}` | 修改 Key 启用/暂停、Scopes、限额 `policy`、执行模式 | Req: `AiKeyPatchRequest` |
| `DELETE /api/ai/keys/{key_id}` | 永久吊销 Key（置 `revoked` 并立即驱逐缓存 + 断开携带该 Key 的活跃 WS 连接） | `{ status: "revoked", key_id }` |
| `GET/PATCH /api/ai/policy` | 获取或更新全局风控配置（回撤熔断阈值、提案 TTL、价格漂移容限） | `AiGlobalControlConfig` |
| `POST /api/ai/kill-switch` | 激活 / 解除全局急停开关 | Req: `{ active, reason?, cancel_open_ai_orders?, cancel_armed_ai_triggers? }` |
| `POST /api/ai/circuit-breaker/reset` | 人工复位 `OPEN` 状态的熔断器到 `CLOSED` 或 `HALF_OPEN` | Req: `{ target_state: "CLOSED" | "HALF_OPEN", note? }` |
| `GET /api/ai/proposals` | 查询提案队列（支持 `?status=PENDING&limit=50`） | `AiProposal[]` |
| `POST /api/ai/proposals/{id}/approve` | 批准并执行 HITL 提案（附带漂移检测与 `client_order_id` 幂等保护） | Req: `{ force_ignore_drift?: bool }`；Resp: `{ status: "EXECUTED", order? , trigger? }` |
| `POST /api/ai/proposals/{id}/reject` | 拒绝 HITL 提案 | Req: `{ reason? }` |
| `GET /api/ai/audit` | 分页检索 AI 审计流水与归因统计（`key_id`, `outcome`, `symbol`, `since`, `limit`） | `{ items: AuditEvent[], stats: AttributionSummary }` |
| `POST /api/ai/copilot/analyze` | 调用南向 `AI_GATEWAY_API_KEY` 对指定标的执行结构化研判，可选生成 `PENDING` 提案 | Req: `{ symbol, market?, timeframe?, create_proposal?: bool }` |

#### 现有业务端点对 `AgentPrincipal` 的兼容规则

- Agent 调用既有 `POST /api/orders`、`DELETE /api/orders/{id}`、`POST /api/triggers`、`PATCH/DELETE /api/triggers/{id}` 时：
  - 请求体可选增加 `ai_reason: Optional[str]`、`confidence: Optional[float]`。
  - 若经 `AiRiskGuard` 判为 **Dry-Run** → 返回 `200` (`dry_run: true`)；若判为 **HITL 挂起** → 返回 `202 Accepted`（携带 `proposal`）；若直接放行 → 返回原标准 `200 Order/Trigger` 对象（多携带 `source="ai"`, `ai_key_id`）。
  - 删除/取消护栏：`agent` 仅允许撤销由自己（`ai_key_id` 匹配）创建的订单与触发器，不可误撤人工挂单（否则 `403`）。

### 7.2 WebSocket 下行新增事件类型 (`/ws`)

| `type` | 触发时机 | `data` 载荷关键字段 |
| :--- | :--- | :--- |
| `AI_PROPOSAL_PENDING` | Agent / Copilot 产生新的 HITL 待审批提案 | 完整 `AiProposal` 对象 |
| `AI_PROPOSAL_RESOLVED` | 提案被批准、拒绝、过期或 Kill Switch 清场 | `{ proposal_id, status, resolved_by, result_order_id?, note? }` |
| `AI_KILL_SWITCH_CHANGED` | 管理员切换 Kill Switch 状态 | `{ active, reason, updated_at, cancelled_orders, cancelled_triggers }` |
| `AI_CIRCUIT_OPENED` | 自动触发每日回撤或连续拒单熔断 | `{ circuit_state, reason, opened_at }` |

### 7.3 MCP Server 适配 (`backend/app/mcp_server.py`)

提供轻量 Python MCP 服务入口（基于官方 `mcp` SDK 或兼容 stdio/HTTP SSE 封装），供 Claude Desktop / Cursor / OpenClaw / 自研 Agent 挂载，**底层仅通过内部 REST 或同一 `AiRiskGuard + Broker` 实例调用**，绝不另起一套绕过护栏的交易通路：

- 只读 Tools：`get_markets()`, `get_market_context(symbol, timeframe)`, `get_orderbook_depth(symbol)`, `get_portfolio()`, `list_orders()`, `list_triggers()`
- 受控写入 Tools：`propose_or_place_order(symbol, side, order_type, quantity, price?, ai_reason, confidence, dry_run?)`, `propose_or_place_trigger(...)`, `cancel_my_order(order_id)`
- 安全约定：Tool 描述明确向 LLM 暴露当前 Key 权限（只读 / HITL / 限额）并在参数 schema 强制要求 `ai_reason` 与 `client_order_id`。

---

## 8. 南向 LLM 网关接入 (`ai_copilot.py` · 适配 MangoApi)

若需启用后端 AI 研判副驾功能：

1. **环境变量配置**（[config.py](../backend/app/core/config.py)，全部留空即优雅禁用 Copilot 能力，不影响核心交易）：
   ```ini
   AI_GATEWAY_BASE_URL=https://api.mangoqwq.com/v1
   AI_GATEWAY_API_KEY=sk-...                # 仅 /etc/schwab-trader.env 持有（低额度专属项目 key）
   AI_COPILOT_MODEL=gpt-4o-mini             # 或网关支持的高性价比推理模型
   AI_COPILOT_TIMEOUT_SECONDS=25
   AI_COPILOT_CACHE_TTL_SECONDS=60
   ```
2. **输入隔离与反注入原则**：
   - 将行情上下文（`ModelFeatureExporter.format_agent_market_context` + 最近 K 线特征 + 当前账户总权益/仓位占比）以严格 **System Prompt 角色规则 + User JSON Payload** 隔离喂入模型。
   - 强制请求 `response_format={"type": "json_object"}` 并用 Pydantic 校验输出 Schema：`{ stance: "bullish"|"bearish"|"neutral", confidence: float, action: "BUY"|"SELL"|"HOLD", suggested_order_type, suggested_price, suggested_quantity_usd, stop_loss, take_profit, reasoning }`。
   - **永不自动直连下单**：哪怕配置了南向 Key，Copilot 输出默认最高权限也只是**生成一条 `AiProposal(status="PENDING")`**，由操盘手在 UI 审核点击批准后才经 `broker.submit_order()` 入账（若未来要支持全自动策略，必须显式绑定一张开启 `auto` 模式且受 `AiRiskGuard` 限额锁死的独立 `AgentKey`）。

---

## 9. 前端 AI 管控台设计（Desktop + Mobile 双端闭环）

严格遵守本项目「桌面/移动双树同步 + `awesome-ui-kit` 原语复用 + 标量 Zustand selector + CSS Modules Tokens」约束：

### 9.1 状态层与推送同步

- **新建 `frontend/src/store/aiControlStore.ts`**：
  - 状态：`status`, `keys`, `globalConfig`, `proposals`（按时间倒序）, `auditEvents`, `attribution`, `newlyCreatedRawKey`（**仅内存态临时保留弹窗展示一次，关闭对话框即刻置空，严禁写入 `localStorage` / `persist`**）。
  - Actions：`fetchAiStatus()`, `createKey()`, `updateKey()`, `revokeKey()`, `toggleKillSwitch()`, `resetCircuitBreaker()`, `approveProposal()`, `rejectProposal()`, `fetchAudit()`, `runCopilotAnalysis()`。
  - **登出/401 清场**（对齐 [authStore.ts](../frontend/src/store/authStore.ts#L101-L135) 规范）：在 `authStore.logout()` 中联动调用 `useAiControlStore.getState().reset()`。
- **扩展 [marketStore.ts](../frontend/src/store/marketStore.ts)**：
  - 在 `BACKEND_EVENT` 分支新增处理 `AI_PROPOSAL_PENDING`、`AI_PROPOSAL_RESOLVED`、`AI_KILL_SWITCH_CHANGED`、`AI_CIRCUIT_OPENED`，实时更新 `useAiControlStore` 并在有新待批提案时触发带去重 key 的 `notificationStore` 强提示（点击直达提案）。

### 9.2 页面路由与组件拓扑

1. **全局导航与高危快捷入口**：
   - 路由 `/ai`（在 [App.tsx](../frontend/src/App.tsx) 注册懒加载 `<AiControlPage />`，与 `/overview`、`/trade` 等同级受 `<PrivateRoute>` 保护）；`GlobalCommandPalette`（`⌘K`）新增跳转到 `/ai` 与快捷触发 Kill Switch。
   - [TopNav.tsx](../frontend/src/components/Layout/TopNav.tsx) 与移动底部/账号菜单新增 `AI Control` 入口及待批角标数字（仅当 `pendingCount > 0` 或 `killSwitchActive` 时高亮红/琥珀提示点）。
   - **全局顶部状态条（当 `killSwitchActive || circuitState === 'OPEN' || pendingProposals.length > 0`）**：在 `DesktopLayout` / `MobileLayout` 顶栏展示紧凑提示条，允许任意页面（如在 `/trade` 看盘时）一秒点「急停」或直接「批准 / 拒绝」待批提案。
2. **AI 管控中心页面拆分（拒绝单文件膨胀，严格按模块拆目录 `frontend/src/components/AiControl/`）**：
   - `frontend/src/pages/AiControlPage.tsx`（桌面外壳）与 `frontend/src/pages/mobile/AiControlPage.mobile.tsx`（移动端紧凑卡片流与底部抽屉审批）。
   - **`AiSafetyBanner.tsx`**：Kill Switch 一键急停/恢复（带二次确认与「同时撤销未成交 AI 挂单/触发器」复选项）+ 熔断状态灯（复用 `StatusIndicator`）+ 今日 AI 累计交易额进度条。
   - **`ProposalApprovalQueue.tsx`**：展示每条 `PENDING` 提案的标的、市场标签、方向、数量、参考价与现价偏离%、估算 USD 占比、`ai_reason` 推理摘要、剩余倒计时 TTL，提供一键「批准执行 / 拒绝」。
   - **`AgentKeysManager.tsx`**：API Key 列表（`key_prefix`、状态、执行模式、`allowed_markets`、单笔/日上限、今日已用额、最后使用时间与 IP），新建弹窗带分步策略配置，创建成功后用专门的一次性复制弹层展示 `raw_key`（提醒关闭后不再显示）。
   - **`AuditAndAttributionPanel.tsx`**：使用 `AnimatedCounter` / 表格对比「人工交易 vs AI Key 分组」成交笔数、胜率与已实现盈亏，附按 Key/结果/标的筛选的审计日志流（展示拦截码与拒绝原因）。
   - **`AiCopilotCard.tsx`**（当 `status.copilot_configured === true` 时显示；未配密钥时优雅提示配置后端 `AI_GATEWAY_API_KEY`）：支持选标的跑一次 AI 结构化研判，一键将建议转为 `HITL` 提案或直接跳 `/trade` 填单。
3. **双语国际化 (`frontend/src/i18n/locales/{zh-CN,en-US}.ts`)**：完整补全 `nav.aiControl` 与 `aiControl.*` 词条，保证中英文切换无硬编码漏译。

---

## 10. 生产运维、安全性与测试门禁

### 10.1 新增配置与 `aws-oregon` 部署对齐

- **环境变量（`/etc/schwab-trader.env`）**：
  - `AI_KEY_PEPPER`（建议随机 32B hex；不设则回退 `ADMIN_TOKEN` 做 HMAC key）
  - `AI_GATEWAY_BASE_URL`、`AI_GATEWAY_API_KEY`、`AI_COPILOT_MODEL`（仅启用 Copilot 时按需配置）
- **资源与依赖影响**：
  - 后端新增零重量级 ML 包（`httpx` 已在 `requirements.txt`，SQLite 为 Python 标准库 `sqlite3`），不会推高 `aws-oregon`（2C2G）常驻内存或引发 OOM；`deploy/schwab-trader.service` 现有 `MemoryLow=400M` / `MemorySwapMax=64M` 无需改动。
  - `data/` 目录已被 `deploy.yml` `--exclude 'data'` 保护，`ai_keys.json`、`ai_config.json`、`ai_control.db` 随每次 CI 自动跨版本留存。

### 10.2 威胁矩阵与防御要点

| 威胁场景 | 防御措施 |
| :--- | :--- |
| Agent Key 泄露到前端/浏览器或日志 | 创建时仅回显一次；后续接口仅返回 `key_prefix`；服务器落盘存 HMAC-SHA256；后端日志脱敏滤波器同步过滤 `stk_agent_` |
| Prompt 注入诱导 AI 下天价单或跨市场乱买 | `AiRiskGuard` 硬限额 + `allowed_markets/symbols` + 持仓占比上限，在代码层强制拒单，不依赖 LLM 语义服从 |
| Agent 绕过 `/api/orders` 改打 `/api/triggers` 建高额触发器 | `TriggerService` 创建与触发**双节点校验 `AiRiskGuard`**；Trigger 触发时若 Kill Switch/熔断已开启直接撤单拒投 |
| Agent 恶意或异常调用 `/api/portfolio/reset` 或修改自身配额 | 路由层 `Depends(require_owner)` 硬隔离，`agent` 身份一律返回 `403 Forbidden` |
| 提案审批时行情已剧烈跳空导致高买低卖 | `approve` 强制核对 `proposal.expires_at` 与 `max_price_drift_pct`，超限报 `409 Conflict` |

### 10.3 自动化测试与巡检覆盖矩阵

1. **后端 (`backend/tests/`)**：
   - `test_ai_auth.py`：Agent Key 签发/哈希比对/一次回显、过期与吊销 `403`、`/api/portfolio/reset` 与 `/api/ai/*` 拒收 Agent Key、`CF-Connecting-IP` 连续错 Key 触发 `429`、WS 握手读/写权限隔离。
   - `test_ai_guard.py`：7 层风控边界（`USD/HKD/JPY/CNY` 经 `FxService` 换算后精确截断）、`hitl` 队列与漂移拒批、`dry_run` 零副作用、`kill_switch` 冻结及自动撤 AI 挂单/触发器、日回撤与连续拒单三态熔断、触发器创建与触发二次拦截至 `cancelled`。
   - `test_ai_copilot.py`：Mock 上游 `MangoApi` JSON 输出与异常降级（超时/畸形 JSON 不崩溃、不直下单）。
2. **前端 (`frontend/src/`)**：
   - `aiControlStore.test.ts`：审批/急停状态流、WS `AI_PROPOSAL_PENDING` 事件联动、登出清场与 `newlyCreatedRawKey` 不进 `localStorage` 断言。
   - 双端组件构建与 `tsc --noEmit` 验证。
3. **生产契约巡检 (`scripts/prod_audit.py`)**：
   - 新增匿名 `/api/ai/status == 401`、携带管理员 Token 读取 `/api/ai/status == 200`、以及若配置沙箱自测则验证无效 `stk_agent_` Key 返回 `401`。

---

## 11. 分期开发文件级实施清单

### Phase 1 · 鉴权分权、Key 存储、Kill Switch 与审计骨架（✅ 已落地）
- **后端新增**：`backend/app/models/ai.py`、`backend/app/core/ai_auth.py`、`backend/app/engine/ai_audit.py`
- **后端修改**：`backend/app/core/auth.py`（`AuthPrincipal` + `require_owner` / `require_scope`）、`backend/app/core/config.py`（`ai_key_pepper`）、`backend/app/main.py`（装配 `AiKeyStore`/`AiAuditStore`/`AiRiskGuard`、`/ws` Agent 鉴权与 `_RedactAgentKeyFilter`）、`backend/app/api/websocket_manager.py`（角色/Scope 元数据与私密广播隔离）、`backend/app/api/routes.py`（`/api/ai/*` Owner 管控端点）
- **测试**：`backend/tests/test_ai_auth.py`

### Phase 2 · 确定性风控护栏、HITL 审批队列与 `TriggerService` 联动（✅ 已落地）
- **后端新增**：`backend/app/engine/ai_guard.py`
- **后端修改**：`backend/app/models/trading.py` & `backend/app/engine/trigger_service.py`（`source`/`ai_key_id`/`ai_reason` 归因字段与触发前 `pre_execute_guard` 二次风控）、`backend/app/api/routes.py`（`/orders`、`/triggers` 接入 7 层 `AiRiskGuard`、HTTP 202 HITL 队列、漂移检验审批与拒绝、熔断重置）、`backend/app/main.py`（成交与触发器归因至 `ai_control.db`）
- **测试**：`backend/tests/test_ai_guard.py`

### Phase 3 · 前端 AI 管控台（桌面 + 移动）与 MCP 协议适配器（✅ 已落地）
- **前端新增**：`frontend/src/types/ai.ts`、`frontend/src/store/aiControlStore.ts`、`frontend/src/store/aiControlStore.test.ts`、`frontend/src/components/AiControl/{AiGlobalAlertBar,AiSafetyBanner,ProposalApprovalQueue,AgentKeysManager,AuditAndAttributionPanel,GlobalPolicyAndMcpPanel,index}.ts(x)`、`frontend/src/components/awesome-ui/{ToolApprovalCard,CodeBlock}.tsx`、`frontend/src/pages/AiControlPage.tsx(.module.css)`、`frontend/src/pages/mobile/AiControlPage.mobile.tsx(.module.css)`
- **前端修改**：`frontend/src/App.tsx`、[`TopNav.tsx`](../frontend/src/components/Layout/TopNav.tsx)、`DesktopLayout.tsx` / `MobileLayout.tsx`、`AdaptiveLayout.tsx`、`AccountPage.mobile.tsx`、[`authStore.ts`](../frontend/src/store/authStore.ts)、[`marketStore.ts`](../frontend/src/store/marketStore.ts)、`worker/marketDataWorker.ts`、`automationStore.ts`、`GlobalCommandPalette.tsx`、`OpenOrders.tsx`、`TriggerList.tsx`、`OrdersPage(.mobile).tsx`、`frontend/src/store/trading/reconcile.ts`、`frontend/src/i18n/locales/{zh-CN,en-US}.ts`
- **后端新增（MCP）**：`backend/app/mcp_server.py` + `backend/tests/test_mcp_server.py` + `scripts/prod_audit.py` 新增 `/api/ai/*` 门禁与脱敏巡检

### 全栈深度 Review 迭代加固（2026-12-12）
- **后端安全与并发**：`auth.py` 429 限流按 `(bucket, ip)` 隔离 `owner`/`agent`，防止外部探针锁死 Kill Switch；`/ws` 握手强制检验 `Origin`（防 CSWSH）及 `ADMIN_TOKEN`、限流返回 `4429`、`asyncio.to_thread` 卸载钥匙 HMAC 验证与成交快照查询；`ai_auth.py`/`ai_guard.py`/`state_store.py`/`ai_audit.py` 强制 `0o600` 文件权限、写入失败内存回滚并抛 500；`main.py` 日志脱敏挂接到子 handler 并覆盖 `args` dict 与异常堆栈。
- **风控、提案原子性与撮合**：`ai_audit.claim_proposal_for_execution` 实现 `PENDING -> EXECUTING` 原子抢占锁（并发审批严格返回 1 成功 + 1 `409 Conflict`）并在异常/拒单时释放；提案审批前复验 Kill Switch、熔断、Key 状态、allowlists 及 `quote_ref_price` 漂移；`routes.py` `client_order_id` 按 `principal` 隔离并接入 SQLite 持久幂等与挂单敞口预扣（含 `_ai_fx_usd_per_unit` 未知币种 fail-closed）；`TriggerService` 修复闭市穿越基准保存、`percent` `SELL` 按持仓占比算量、`HALF_OPEN` 拦截与跨 Key OCO 隔离；`PortfolioLedger` 平仓 `SELL` 填入 `realized_pnl` 使 AI 归因实时入账；`/portfolio/reset` 同步重置每日净值基准与幂等表。
- **MCP 与前端联动 parity**：`mcp_server.py` 支持 `trail_value`/`trail_type` 与 `time_in_force`/`linked_trigger_id`、拦截路径穿越、优雅处理非对象 JSON-RPC 帧与 `httpx.HTTPError`；`marketDataWorker.ts` 放行 `TRIGGER_FIRED` 及全部 `AI_*` 事件并触发高优 Toast + 15s 可见性感知对账轮询；`AiControlStore` 新增单提案并发锁、跨会话 epoch 守卫与未加载队列角标精确计数；桌面/移动 UI 修通移动端 `/ai` 滚动、暗黑主题与移动审计卡片、`AgentKeysManager` 策略编辑（保留 `0` 阈值）及 Kill Switch 解除二次确认，并在 `OpenOrders`/`TriggerList`/`OrdersPage`（筛选/抽屉/CSV）全量补齐 AI 归因展示。

### 深度 Review 二轮并发/风控/行情一致性加固（2026-12-13）
- **每 Key 串行化与执行上下文归因**：`AiRiskGuard.key_lock(key_id)` 对 `/api/orders`、`/api/triggers` 与 `/api/ai/proposals/{id}/approve` 实施同 Key `RLock` 串行化，消除不同 `client_order_id` 并发突破 `max_orders_per_hour` / `max_daily_volume_usd` / `allow_margin` 上限的 TOCTOU；`ProposalStatus` 接纳瞬态 `'EXECUTING'` 状态；`ai_audit.count_recent_key_writes` 与 `last_symbol_write_age_seconds` 仅统计 Agent 真实交易动作（`order.submit`/`order.propose`/`trigger.create`/`trigger.propose`），避免 owner 建 Key/审批误扣配额；`matching_engine.order_attribution_context` 确保同步撮合回调即时具备 `source`/`ai_key_id`/`ai_proposal_id`/`ai_reason`。
- **零价保护、触发器风控对齐与接口收敛**：`AlpacaPaperBroker.on_quote` 与 `PortfolioLedger.update_quote`/撮合路径忽略 `last <= 0` 无成交盘口；`AiRiskGuard` 抽出共享 `_open_order_reservations(quote_fn=...)` 与 `_capital_check_error(...)` 对齐下单/建触发器/触发前（`percent BUY` 遵循 `allow_margin`、同步 live `trigger.allow_margin`、非碎股整手下限、做空超额与 `REJECTED` 不误消 OCO 兄弟）；`reset_circuit` 传入实时净值重设 `day_start_equity` 防回撤复跳；`GET /api/market/model-context` 依 `portfolio:read` scope 过滤持仓；`TriggerCreateRequest` 枚举严格 `Literal` 校验；`_RedactAgentKeyFilter` 自动格式化并脱敏 `exc_info` 堆栈；`/ws` 握手注册前复核 Key 状态并由 `ws_manager._send_many` 调用 `close()` 清理慢/死连接。

### Phase 4 · 南向 LLM 研判副驾接入 (`MangoApi` / OpenAI 兼容网关，预留扩展)
- **后端新增**：`backend/app/engine/ai_copilot.py`、`backend/tests/test_ai_copilot.py`
- **后端修改**：`backend/app/api/routes.py`（`POST /api/ai/copilot/analyze`）
- **前端新增**：`frontend/src/components/AiControl/AiCopilotCard.tsx`
