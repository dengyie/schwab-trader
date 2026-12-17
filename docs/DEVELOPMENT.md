# Schwab Trader Hub — 开发与架构指南

> **维护基线**：`2026-12-12` · Git `main` (`f19b2dc`) · 生产域名 `https://trader.mangoqwq.com`  
> **相关文档**：[项目 README](./../README.md) · [中文 README](./../README.zh-CN.md) · [K线无截断滑动设计](./plan-kline-uncapped-scroll.md)

---

## 1. 系统定位与总体架构

**Schwab Trader Hub** 是一个覆盖 **美股（US）、港股（HK）、日股（JP）、A 股（CN）与 24/7 加密货币（CRYPTO）** 的多市场虚拟/纸面交易终端与量化 AI 模型网关。系统以 **单进程 FastAPI 后端（托管 Vite/React 静态产物）** 运行在生产主机上，通过全双工 WebSocket 与 REST 分层缓存向桌面端与移动端提供一致的行情、资产净值、委托状态机及结构化模型上下文。

```mermaid
flowchart TD
    Client["Web 客户端 (Desktop + Mobile SPA / Web Worker)"]
    CF["Cloudflare Edge (Origin Rule 443 -> 8443)"]
    Caddy["aws-oregon Caddy (:8443 tls internal)"]
    API["FastAPI + WebSocketManager (:8800)"]
    RouterBroker["MarketRouterBroker (统一账本与时钟)"]
    AlpacaBroker["AlpacaPaperBroker (US Paper REST)"]
    VirtualBroker["VirtualMatchingEngine + PortfolioLedger (HK/JP/CN/CRYPTO + SIM)"]
    JsonState["JsonStateStore (virtual_book.json / auth_sessions.json)"]
    MultiFeed["MultiMarketFeed (统一行情路由器)"]
    USFeed["AlpacaMarketFeedService (IEX WS + Yahoo Bars + DefeatBeta)"]
    IntlFeed["YahooQuoteFeed (HK/JP/CN 轮询)"]
    CryptoFeed["CryptoFeedService (Coinbase L2/Trades/Candles + Yahoo Fallback)"]
    Indices["market_indices.py (全球指数 + CoinGecko + Fear & Greed)"]
    BarCache["BarCache (RAM LRU + 磁盘 v2 / 历史段 disk-only)"]

    Client -->|"HTTPS / WSS"| CF --> Caddy --> API
    API --> RouterBroker
    API --> MultiFeed
    API --> Indices
    RouterBroker -->|"US"| AlpacaBroker
    RouterBroker -->|"HK / JP / CN / CRYPTO"| VirtualBroker
    VirtualBroker --> JsonState
    MultiFeed -->|"US"| USFeed
    MultiFeed -->|"HK/JP/CN"| IntlFeed
    MultiFeed -->|"CRYPTO"| CryptoFeed
    USFeed --> BarCache
    IntlFeed --> BarCache
    CryptoFeed --> BarCache
```

### 核心设计原则

1. **后端单一事实账本（Single Ledger Ownership）**：资金、持仓、成交、委托状态均由服务端 broker 持有；前端 `tradingStore` / `walletStore` 不虚构盈亏或余额，只维护尚未到达触发条件的本地前置风控规则。
2. **数据诚实性门控（Truthful Degradation）**：
   - 无数据/缺失行情不填 `0` 或假曲线（`/api/portfolio/history` 无记录时返回 `404` 交由前端渲染 EmptyState）；
   - IEX 盘后/冷门股出现单边或超宽点差（`MAX_QUOTE_SPREAD_BPS`）时显式标记 `book_available=False` 并清零 `bid/ask`，避免误导市价成交；
   - 开市期内报价超过 `120s` 无更新才标 `is_stale=True`，休市收盘价不误报故障。
3. **跨市场规则纯函数单源（`markets.py` <-> `marketsStore.ts`）**：符号解析、最小跳动（Tick Tiers）、整手数量、涨跌停幅度、T+0/T+1 交收约束由纯函数集中定义，REST、WS 与撮合引擎共用同一契约。

---

## 2. 仓库目录与核心模块

```text
schwab-trader/
├── .github/workflows/deploy.yml          # GitHub Actions CI & aws-oregon rsync 原子部署流水线
├── deploy/
│   ├── schwab-trader.service             # systemd 单元模板（schwab-deploy · aws-oregon 2C2G）
│   ├── sysctl-99-schwab-lowmem.conf      # vm.swappiness=20 低内存宿主机守护
│   └── apply-resource-guard.sh           # cgroup MemoryLow / OOMScoreAdjust / user.slice IOWeight 脚本
├── docs/
│   ├── AI-CONTROL-PLANE.md               # AI 管控平面、Scoped API Key、HITL 与 MCP 开发文档（Phase 1-3 已落地）
│   ├── DEVELOPMENT.md                    # 本文档
│   └── plan-kline-uncapped-scroll.md     # K线游标深史与 CF 缓存架构设计
├── scripts/prod_audit.py                 # 生产契约巡检脚本（health/auth/bars/CF/WS）
├── start.sh                              # 本地开发一键启动器（默认 --sim，--real 慎用）
├── backend/
│   ├── requirements.txt
│   ├── app/
│   │   ├── main.py                       # FastAPI lifespan、MultiMarketFeed/Router 装配、/ws、/health、SPA 托管
│   │   ├── core/
│   │   │   ├── auth.py                   # X-Auth-Token + st_session HttpOnly Cookie + IP 限速
│   │   │   ├── config.py                 # Pydantic Settings 环境变量契约
│   │   │   ├── markets.py                # 5 大市场注册表、resolve_symbol、validate_order、tick_size_for
│   │   │   └── timeframes.py             # 8 周期常量、TTL、历史分页上限与 Yahoo 映射
│   │   ├── models/trading.py             # Quote / Bar / Trade / Order / Position / Portfolio 模型
│   │   ├── adapters/
│   │   │   ├── alpaca_adapter.py         # Alpaca IEX WS/REST 协议解析与纳秒时间戳快路径
│   │   │   ├── yahoo_adapter.py          # Yahoo v8 chart REST 适配、4h 聚合与 429 计数
│   │   │   ├── crypto_history_adapter.py # CRYPTO 多源全史日线拼接（CoinCodex/Bitstamp/Bitfinex/Yahoo/Coinbase）与 UTC 周月聚合
│   │   │   ├── defeatbeta_adapter.py     # DuckDB 直扫 HuggingFace Parquet 美股深史日线兜底
│   │   │   ├── schwab_adapter.py         # Schwab Level-1 / pricehistory 解析器（尚未接 live broker）
│   │   │   └── model_exporter.py         # Pandas/Polars 记录导出、SMA20/RSI14/Returns 与 LLM 上下文
│   │   ├── engine/
│   │   │   ├── base_broker.py            # BaseBroker 抽象接口
│   │   │   ├── market_router.py          # MarketRouterBroker：US 与虚拟账本多路合账/合曲线
│   │   │   ├── alpaca_broker.py          # AlpacaPaperBroker（US 实盘纸面 REST 执行与 5s 缓存）
│   │   │   ├── matching_engine.py        # VirtualMatchingEngine（限价/市价/止损/追踪止损/边界落盘）
│   │   │   ├── portfolio_ledger.py       # 多币种持仓+USD 基准账本（加权成本与 FX 锁定）
│   │   │   ├── fx_service.py             # HKD/JPY/CNY 对 USD 实时汇率与 sanity band 守卫
│   │   │   ├── multi_market_feed.py      # MultiMarketFeed：US / Intl / CRYPTO 三路行情与健康聚合
│   │   │   ├── alpaca_market_feed.py     # US IEX 流、深史 walker、日线兜底与盘后点差门控
│   │   │   ├── yahoo_feed.py             # HK/JP/CN 按需并发池轮询与 BarCache
│   │   │   ├── crypto_feed.py            # CRYPTO Coinbase L2/Trades/Stats + 多源 10–16+ 年全史日/周/月及 Bitfinex 4h/1h 分段桥接
│   │   │   ├── trigger_service.py        # TriggerService：服务端持久化条件/止盈止损触发器（triggers.json）
│   │   │   ├── bar_cache.py              # RAM LRU + 磁盘 v2/v3 缓存 + disk-only 深史段 + 单飞冷却
│   │   │   ├── market_indices.py         # GLOBAL_INDICES 12 大指数 + CoinGecko + Fear&Greed + Leaders
│   │   │   └── state_store.py            # 原子临时文件写入 + 损坏隔离目录解析
│   │   └── api/
│   │       ├── routes.py                 # 全量 /api/* REST 路由、client_order_id 幂等与 ETag 缓存头
│   │       └── websocket_manager.py      # 多连接鉴权门控、25FPS 报价合并、symbol refcount 与释放钩子
│   └── tests/                            # 29 个测试模块
└── frontend/
    ├── package.json / vite.config.ts
    └── src/
        ├── App.tsx                       # Lazy 路由、cookie 会话建立、market registry 5min 轮询、401 全局清场
        ├── worker/                       # marketDataWorker.ts + orderbook.ts（盘口/VWAP/健康度后台算力）
        ├── services/                     # apiClient.ts、marketDataService.ts、klineMerge.ts
        ├── store/                        # authStore、marketsStore、marketStore、tradingStore、walletStore、watchlistStore、automationStore、notificationStore
        ├── utils/                        # theme.ts、versionCheck.ts、money.ts、orderValidation.ts、sessionStats.ts、timeFormat.ts、errorHandler.ts
        ├── components/
        │   ├── awesome-ui/               # LiquidGlass、SpotlightGlareCard、AnimatedCounter、StatusIndicator、AgentStepTimeline、ToolCallBadge 等 13 原语
        │   ├── ui/                       # Token-native 设计原语（SurfaceCard、StatTile、StatusPill、PageHeader、SegmentedTabs、SearchInput、ModalDrawer + ui.test.tsx）
        │   ├── AiControl/                # AI 急停/熔断横幅、HITL 审批台、Key 管理、审计归因与 7 层风控时间线
        │   ├── Chart/                    # TradingView Lightweight Charts 5.x + 左滑深史自动预填
        │   ├── Layout/                   # AdaptiveLayout（768px 断点完全分叉 DesktopLayout / MobileLayout）
        │   ├── OrderEntry/               # Desktop 下单台（与 MobileOrderEntry 共享 utils/orderValidation.ts）
        │   ├── Overview/                 # OverviewHeroCard、GlobalIndicesSection、HoldingsBreakdownSection
        │   ├── VersionUpdateBanner/      # 底部发版感知通知条（version.json + WS 重连 + vite:preloadError）
        │   └── GlobalCommandPalette.tsx  # Cmd/Ctrl+K 快速跳转、标的直达、主题/语言切换
        └── pages/                        # AssetDetailPage(/overview)、TradePage、MarketsPage、WalletPage、OrdersPage、AiControlPage(/ai)、SettingsPage、AuthPage + pages/mobile/*
```

---

## 3. 五大市场域规则与符号路由

规则权威源码位于 [backend/app/core/markets.py](../backend/app/core/markets.py)，前端镜像位于 [frontend/src/store/marketsStore.ts](../frontend/src/store/marketsStore.ts)。

| 市场 (`code`) | 交易所 / 时区 | 计价币种 | 交易时段（当地时间） | 最小单位 (`lot_size`) / 小数股 | 交收 / 涨跌幅限制 | 符号规则与目录数 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`US`** | NYSE / NASDAQ (`America/New_York`) | `USD` (`decimals=2`) | `09:30–16:00` ET | `1` / 不支持 | `T+0` / 无 | 无后缀（如 `SPY`, `BRK.B`）；目录 `14` 只 |
| **`HK`** | HKEX (`Asia/Hong_Kong`) | `HKD` (`decimals=2`) | `09:30–12:00`, `13:00–16:00` | `100` / 不支持 | `T+0` / 无 | 4 位左补零 + `.HK`（如 `0700.HK`）；目录 `12` 只 |
| **`JP`** | TSE (`Asia/Tokyo`) | `JPY` (`decimals=0`) | `09:00–11:30`, `12:30–15:30` | `100` / 不支持 | `T+0` / 无 | 4 位 + `.T`（如 `7203.T`）；目录 `12` 只 |
| **`CN`** | SSE / SZSE (`Asia/Shanghai`) | `CNY` (`decimals=2`) | `09:30–11:30`, `13:00–15:00` | `100` / 不支持 | `T+1` / `±10%`（`300/301/688/689` 为 `±20%`） | 6 位 + `.SS`/`.SZ`（`.SH` 折叠为 `.SS`，显式 `.SS/.SZ` 优先以防指数与深证代码混淆）；目录 `12` 只 |
| **`CRYPTO`** | 24/7 Spot (`UTC`) | `USD` (`decimals=2`) | 全年无休 (`00:00–23:59:59`) | `1` / **支持小数 (`qty_decimals=8`)** | `T+0` / 无 | 仅接受 `USD`/`USDT`/`USDC` 计价（如 `BTC-USD`, `ETH/USDT` 归一化），显式拒绝 `BTC`/`EUR` 等交叉报价对；目录 `12` 只 |

### Tick Size 分档

- **US**：`< $1` 为 `0.0001`，其余 `0.01`。
- **HK**：港交所 11 档阶梯（`0.001` 到 `5.0`，开区间上界不含）。
- **JP**：东证 6 档（`1` 到 `1000` JPY）。
- **CN**：固定 `0.01` CNY。
- **CRYPTO**：`< $0.01 -> 1e-8`，`< $1 -> 1e-5`，`< $100 -> 1e-4`，其余 `0.01`。

---

## 4. 行情管道、缓存与撮合执行

### 4.1 多源行情管道与降级链

1. **US (`AlpacaMarketFeedService`)**：
   - 实时流：连接 Alpaca IEX WS；**注意同一对 Alpaca Key 仅允许 1 条活跃 IEX 连接**，`406 connection limit exceeded` 时按 `QUOTA_INITIAL_BACKOFF=5s -> 60s` 退避并在 `/api/health` 暴露 `degraded`。
   - Tick Path 零阻塞：WS 回调存裸 `Quote` 并先触发 `broker.on_quote()` 撮合；仅当 `ws_manager.has_subscribers()` 为真时才执行 `feed.decorate_quote()`（补充日统计/新鲜度）并调度广播，避免无观众空耗 CPU。
   - K 线与深史：新鲜窗口走 Yahoo v8 chart（`5m`/`15m` Yahoo 物理上限实测为 **59 天**，非 60 天）；当游标 `before` 越过 59 天边界（US `5m`/`15m`），自动切换至 Alpaca IEX REST 分页直达 `2016-01-01` 档案底；当 Yahoo 日线被限流或缺失，由 `defeatbeta_adapter` 通过 DuckDB httpfs 扫描 HuggingFace Parquet 数据集填充 `1d`/`1wk`/`1mo`（重打为 `9:30 ET` 交易日开盘时间戳）。
2. **HK / JP / CN (`YahooQuoteFeed`)**：
   - 仅轮询目录或当前活跃订阅（WS `SUBSCRIBE` 与 REST on-demand `180s` 活跃窗），并发池上限 `POLL_CONCURRENCY=5`。
3. **CRYPTO (`CryptoFeedService`)**：
   - 主通道使用 **Coinbase Exchange** 公开 REST（`POLL_SECONDS=1.5s`，`CACHE_SECONDS=1.2s`，`DEPTH_LEVELS=20` L2 深度，`MAX_RECENT_TRADES=30` 逐笔成交，`STATS_TTL_SECONDS=60s`）。
   - 历史与新鲜窗口 K 线优先直采 Coinbase Exchange `/products/{pair}/candles`（原生支持 `1m`/`5m`/`15m`/`1h`/`1d` 及 `1h -> 4h` 聚合、多页游标回溯，429 按退避守卫，`1wk`/`1mo` 与不支持币对自动回退 Yahoo Finance）；若某交易对 Coinbase 返回 404 不支持（记入 `_coinbase_unsupported_at`，冷却 `600s`），实时报价同步回退 Yahoo chart meta。
4. **`BarCache` 分层持久化**：
   - 新鲜窗口写为 RAM LRU + 磁盘 `v2` JSON（`DISK_FORMAT_VERSION=2`），返回陈旧数据同时单飞异步刷新；
   - 历史游标分段（键含 `#h<before>`）严格 **disk-only**（不进 RAM LRU，防 160K+ K线把小内存 VPS 推入 swap thrash），`TTL=7d`，磁盘文件上限按剩余空间 15% 在 `600..4000` 间动态收放，同盘原子重命名（无每写 fsync）。

### 4.2 订单路由、幂等与记账

- **路由切分**：`MarketRouterBroker` 将 `US` 委托发往 `AlpacaPaperBroker`（`BROKER_PROVIDER=alpaca_paper`），其余 4 个市场（`HK`/`JP`/`CN`/`CRYPTO`）及 `--sim` 模式全部在进程内由 `VirtualMatchingEngine` + `PortfolioLedger` 处理。
- **账户与净值聚合**：
  - `get_portfolio()` 合并双账本 `cash`、`initial_capital`、`realized_pnl` 与 `buying_power = sum(max(p.buying_power, p.cash))`，非美元持仓按 `FxService`（Yahoo `HKD=X`/`JPY=X`/`CNY=X`，带合理性区间告警与旧值保底）实时折算为 USD；
  - `get_equity_history()` 使用并集时间戳网格 + 前向填充（carry-forward）求和，解决 Alpaca 交易日网格与虚拟账本时间戳不重叠导致的曲线少算问题。
- **幂等提交与并发保护**：`POST /api/orders` 基于 `client_order_id` 维护单飞锁 `_in_flight` 与 LRU 复放表（`_CLIENT_ORDER_MAP_MAX=1000`），网络抖动重传不重复下单，且 `GET /api/orders` 反向回显 `client_order_id` 支撑前端重启对账。
- **虚拟盘与触发器持久化**：`VirtualMatchingEngine` 在 `submit`/`cancel`/`reset` 与批量 `on_quote` 边界落盘 `virtual_book.json`（失败指数退避 `1s..30s`，退出时 `shutdown_flush()` 兜底），终态订单上限 `MAX_TERMINAL_ORDERS=500`；`TriggerService`（`triggers.json`）在后端协程直接订阅实时 `on_feed_quote` 与 60s REST 保底轮询评估 `order` 类条件/OCO TP/SL 触发器（支持 `last`/`bid`/`ask`/`mid` 穿越、`fixed`/`percent` 仓位），彻底摆脱浏览器关闭盲区，并通过 `TRIGGER_FIRED` WebSocket 帧实时通知前端刷新。

---

## 5. 鉴权、REST API 与 WebSocket 契约

### 5.1 鉴权模型 (`backend/app/core/auth.py`)

支持三种等价凭证：
1. `st_session` HttpOnly Cookie（`POST /api/auth/login` 签发，TTL 7 天，持久化到 `auth_sessions.json`）；
2. `X-Auth-Token` 请求头（携带 `ADMIN_TOKEN` 或会话 token，常用于脚本/`prod_audit.py`）；
3. WebSocket 首帧 `{"action": "AUTH", "token": "..."}`（或兼容旧版 `?token=`，已被 `_RedactWsQueryFilter` 从 uvicorn 日志脱敏）。

防爆破：按客户端 IP 滑动窗口限制错误尝试（`8` 次失败 / `60s` 返回 `HTTP 429`）。

### 5.2 REST API 清单 (`backend/app/api/routes.py`)

| 路由 | 鉴权 | 说明与缓存契约 |
| :--- | :--- | :--- |
| `GET /health` · `GET /api/health` | 公开 | 异步事件循环直答（不进线程池），聚合 `feeds.{us,intl,crypto}` 探针（1s 超时隔离），流配额满时标注 `degraded` |
| `GET /api/auth/verify` · `POST /api/auth/login` | `require_auth` | 验证凭证 / 签发 HttpOnly `SameSite=Strict` 会话 Cookie |
| `DELETE /api/auth/session` | 公开 | 注销并清除当前 Cookie（保证陈旧会话可安全登出） |
| `GET /api/markets` | `require_auth` | 返回 5 大市场规则、`fx_rates` 与各市场实时 `clock` |
| `GET /api/market/symbol-lookup` | `require_auth` | 按 `resolve_symbol` 解析任意非目录代码（如 `BRK.B`, `002415`）并探测 Coinbase/Yahoo 元数据 |
| `GET /api/market/tickers?market=` | `require_auth` | 5s 共享基底 + 请求级实时 quote 叠加，响应体哈希生成弱 `ETag` 支持 `304`（`private, no-cache`） |
| `GET /api/market/bars?symbol=&timeframe=&before=` | `require_auth` | 新鲜窗：`public, max-age=<remaining>` + `X-Cache: HIT/STALE/MISS`；带 `before` 历史段：`public, s-maxage=604800` + `X-Bars-Has-More` / `X-Bars-Oldest`，临时空失败返回 `503 no-store` |
| `GET /api/market/indices` · `/market/crypto/leaders` | `require_auth` | 12 大全球基准指数 + 24 点 sparkline + CoinGecko 宏观/市值榜 + Fear & Greed；`ETag` + `304` |
| `GET /api/market/depth` · `/market/trades` · `/market/quote` · `/market/clock` | `require_auth` | L2 20 档深度、逐笔成交、实时报价与市场时段钟 |
| `GET /api/market/model-context` | `require_auth` | 返回 Quote、Technical Indicators（Cutler RSI14 / SMA20 / Returns）与当前持仓的 LLM Agent JSON |
| `GET /api/portfolio` · `POST /api/portfolio/reset` · `GET /api/portfolio/history` | `require_auth` | 合并净值快照（broker 不可达回 `503`）、按初始占比重设双账本、并集重采样历史净值（无数据回 `404`） |
| `GET /api/orders` · `POST /api/orders` · `DELETE /api/orders/{order_id}` | `require_auth` | 委托列表（回显 `client_order_id`）、单飞幂等下单、撤单（broker 拒绝回 `400` 防假成功） |
| `GET/POST /api/triggers` · `PATCH/DELETE /api/triggers/{trigger_id}` | `require_auth` | 服务端持久化条件单 / OCO 止盈止损触发器 CRUD；支持暂停/恢复与退出重连对账 |

### 5.3 WebSocket 帧协议 (`/ws`)

- **上行动作**：`AUTH`（回 `AUTH_OK`）、`SUBSCRIBE`（`{symbol, market?}`，引用计数 +1 并即刻推最新 `QUOTE_UPDATE`/`DEPTH_UPDATE`/`TRADE_UPDATE`）、`UNSUBSCRIBE`、`PING`（回 `PONG {ts}` 供前端 Worker 计算 RTT）。`SUBMIT_ORDER` 已下线（返回 `ORDER_ERROR`），下单统一走 `POST /api/orders`。
- **下行推送**：`PORTFOLIO_SNAPSHOT`、`QUOTE_UPDATE`（40ms/25FPS 合并）、`BAR_UPDATE`、`TRADE_UPDATE`、`DEPTH_UPDATE`、`ORDER_FILLED`、`TRIGGER_FIRED`。掉线与空闲连接清理均通过 `ws_manager.on_last_watcher_left` 释放 feed 订阅以防动态上限耗尽。

---

## 6. 前端架构与双端约束

### 6.1 布局与路由策略 (`App.tsx` + `Layout/`)

- **代码拆分路由**：`/overview`（默认首屏 `AssetDetailPage` 全球大盘+收益总览）、`/trade`、`/markets`、`/wallet`、`/orders`、`/ai`（AI 管控控制台）、`/settings`、`/auth`（遗留 `/assets` 重定向至 `/overview`）。
- **桌面/移动双树与共用校验**：`AdaptiveLayout` 使用 `useIsMobile()`（`max-width: 768px`）切换 `DesktopLayout`（顶部胶囊 `LiquidGlass` + `TopNav` + `GlobalCommandPalette` `⌘K`）与 `MobileLayout`（`src/pages/mobile/*` + `BottomNav`）；桌面 `OrderEntry.tsx` 与移动 `MobileOrderEntry.tsx` 均采用标量 store selector 并共用 `utils/orderValidation.ts` 的购买力分级、整手/小数步进、CN 涨跌停、最小跳动对齐与收盘排队提示。
- **总览模块拆分**：`AssetDetailPage.tsx` 拆分为 `components/Overview/{OverviewHeroCard,GlobalIndicesSection,HoldingsBreakdownSection}.tsx` 与 `overviewFormatters.ts`（并从 `AssetDetailPage.tsx` 重导出 `chartTimeLabels`）。
- **统一设计系统原语 (`components/ui/`)**：以 `tokens.css` 语义令牌封装 `SurfaceCard`、`StatusPill`、`AiSourceTag`、`MarketBadge`、`StatTile`、`PageHeader`、`SectionHeader`、`SegmentedTabs`、`SearchInput` 与 `ModalDrawer`，包裹复用 `awesome-ui/` 原语（含 `AgentStepTimeline` 与 `ToolCallBadge`）并配合三态 `ThemeToggle variant="segmented"` 保证 Light/Dark 模式视觉一致。

### 6.2 数据流、Worker 与状态清理

- **Web Worker (`marketDataWorker.ts` + `orderbook.ts`)**：脱离主线程运行 WS 连接、心跳与 RTT 采样、盘口聚档、micro-volatility / VWAP 计算、`networkHealth` 评分以及成交流批量刷新。
- **后台降载与风控保活**：页面隐藏时 `AdaptiveLayout` 调用 `pauseFeed()` 断开 WS，仅当 `hasLiveRiskOrders()` 返回 true（存在尚未托管到后端的本地订单或非 `serverManaged` 的纯本地触发器）时才阻止休眠；登录态下单类触发器统一由 `automationStore.ts` 同步到 `/api/triggers`（标记 `serverManaged: true`，浏览器端跳过 `processTriggers` 避免重复下单），并在收到 `TRIGGER_FIRED` 时拉取订单与持仓。`triggerRunner.ts` 对非当前活跃标的的纯本地触发器仍保留每 `30s` REST 轮询兜底。
- **Theme Engine (`utils/theme.ts`)**：支持 `light` / `dark` / `system` 三态，同步维护 `data-theme` 属性、Tailwind `.dark` 类及 `trader-theme-changed` 事件。
- **登出/401 全量清场**：`schwab:unauthorized` 事件会联动清空 `automationStore`、`walletStore`、`tradingStore`、`watchlistStore`、`marketsStore` 与 `notificationStore`，杜绝残余触发器跨会话误发单。

---

## 7. 本地开发、测试与审计

### 7.1 启动脚本 (`./start.sh`)

```bash
# 推荐：全离线模拟模式（synthetic quotes + VirtualMatchingEngine，不连生产 Alpaca IEX）
# 默认登录 token: local-dev-token
./start.sh

# 仅启动后端或连接真实 Alpaca Paper（需先停止线上或其它实例，避免 406 互踢！）
./start.sh --no-frontend
./start.sh --real
```

> **红线提示**：切勿与生产 `aws-oregon` 同时使用 `--real` 或同一对 `ALPACA_API_KEY/SECRET` 启动，否则双方 IEX WS 会每秒互相踢出。

### 7.2 自动化测试命令

```bash
# 后端全量测试（与 CI 环境变量一致，零外网调用）
cd backend
MARKET_DATA_PROVIDER=simulation BROKER_PROVIDER=virtual FX_ENABLED=0 INTL_MARKET_DATA=0 STATE_DIR=off \
  .venv/bin/python -m pytest -q

# 前端类型检查、单测与生产构建
cd frontend
npx tsc --noEmit
npm test -- --run
npm run build
```

### 7.3 生产环境契约巡检 (`scripts/prod_audit.py`)

在生产宿主机执行（从 `/etc/schwab-trader.env` 本地读 token，不回显凭据）：

```bash
ssh aws-oregon "sudo -n /opt/schwab-trader/backend/.venv/bin/python -" < scripts/prod_audit.py
```

---

## 8. CI/CD 与生产部署拓扑

- **CI 流水线 (`.github/workflows/deploy.yml`)**：
  1. `backend-tests`（Python 3.12，`simulation`/`virtual`）；
  2. `frontend-tests`（Node 20，`npm test && npm run build`，产出 `frontend-dist` 制品）；
  3. `deploy`（仅 `push` 到 `main` 且非 PR）：通过 SSH 登录 `aws-oregon`（用户 `schwab-deploy`），同步至 `.staging-<run>-<attempt>` → 备份旧 `backend/frontend-dist` → `rsync --delete` 替换正式目录（保留 `.venv`、`data/`、`__pycache__`）→ `pip install` → `systemctl restart schwab-trader.service`（失败自动回滚并拉活）→ 轮询 `/api/health`、验证匿名 `/api/portfolio == 401` 与公网路由 `200` → 成功末尾自动清除 `$stage` 与过期 `.staging-*` 残留目录。
- **线上入口链路**：`https://trader.mangoqwq.com` → Cloudflare 橙云（Origin Rule 把回源端口 `443` 改写为 `8443`；`/api/market/bars` 开启 `respect_origin` 边缘缓存）→ `aws-oregon`（2C2G）Caddy `:8443 tls internal`（显式放行 `/health`、`/api/*`、`/ws`，其余走 SPA 回退）→ FastAPI Uvicorn `127.0.0.1:8800 --workers 1`。
- **凭据红线**：`ADMIN_TOKEN`、`ALPACA_API_KEY`、`ALPACA_API_SECRET` 仅存于生产 `/etc/schwab-trader.env`（`0600`）与运维机 `~/.config/schwab-trader/prod.env`（`0600`），严禁写入仓库或文档正文。

---

## 9. 2026-12-12 迭代闭环记录与后续远期规划

本轮围绕此前全栈审查识别出的 P0/P1/P2 项完成全面落地闭环：

### 已闭环落地项

1. **[P0 已修复] `GET /api/market/tickers` 冷/热路径 `isStale` 口径统一（修通开市 ETag 304）**
   - 在 `backend/app/api/routes.py` 抽出共享 `_quote_is_stale()`，冷构建与缓存叠加路径对未装饰 `Quote` 一律走同一套 `freshness_updates()` 逻辑，并新增 `test_market_tickers_open_session_stale_etag_consistent`（受控时钟锁住美东开市时段）。
2. **[已修复] 后端未等待协程警告收口**
   - `backend/app/main.py` `_schedule_coro()` 在事件循环未运行或已关闭时显式关闭未调度协程，消除 `_broadcast_order_filled` 的 `RuntimeWarning`。
3. **[P1 已落地] `TriggerService` 服务端持久化触发器与前端 `serverManaged` 联动**
   - 后端新增 `backend/app/engine/trigger_service.py`（持久化至 `triggers.json`）与 `/api/triggers` CRUD 路由、WS `TRIGGER_FIRED` 广播及后台休眠 symbol 保活；
   - 前端 `automationStore.ts` + `authStore.ts` + `marketStore.ts` + `triggerRunner.ts` 自动将登录态下 `order` 类触发器同步为 `serverManaged: true`，跳过本地重复执行并允许隐藏标签页正常断流休眠（附 `automationStore.server.test.ts`）。
4. **[P1 已落地] 双端下单校验收口、标量选择器与 Overview 模块拆解**
   - 新增 `frontend/src/utils/orderValidation.ts`（+ `orderValidation.test.ts`），统一购买力分级校验、整手/小数步进、CN 涨跌停、最小跳动对齐与收盘排队提示；
   - `MobileOrderEntry.tsx` 改用 `selectActiveSymbol` / `selectMid` 等标量 selector，消除盘口跳动导致的整表重渲染，并补齐 CN 涨跌停与外币 tick 对齐；
   - `AssetDetailPage.tsx` 拆分为 `components/Overview/{OverviewHeroCard,GlobalIndicesSection,HoldingsBreakdownSection}.tsx` 与 `overviewFormatters.ts`（保留 `chartTimeLabels` 导出），`/assets` 重定向至 `/overview`，`walletStore.ts` `SUPPORTED_ASSETS` 补齐 `BTC`/`ETH`/`SOL`，并清理 `tradingStore.test.ts` teardown 的异步 `fetch` 泄漏噪音。
5. **[P1 已落地] 部署脚本与运维巡检同步**
   - `.github/workflows/deploy.yml` 成功激活后自动清理 `$stage` 与过期 `.staging-*`；
   - `deploy/schwab-trader.service` 对齐 `aws-oregon` 的 `schwab-deploy`（2C2G）配置注释（保留原 cgroup 内存/OOM/IO 保护）；
   - `scripts/prod_audit.py` 更新 `aws-oregon` 指向并纳入 `CRYPTO` 市场、`feeds.crypto`、`/api/market/{indices,crypto/leaders,depth,trades,bars?symbol=BTC-USD}` 与 `/api/triggers` 鉴权/合约巡检。
6. **[P2 已落地] Coinbase 原生 `/products/{pair}/candles` K 线主源**
   - `CryptoFeedService` 新增 `_fetch_coinbase_candles`（原生 `1m`/`5m`/`15m`/`1h`/`1d` + `1h -> 4h` 聚合 + 多页游标回溯 + 404/429 冷却退避），覆盖冷窗与历史分页；不支持币种及 `1wk`/`1mo` 平滑回退 Yahoo Finance。
7. **[已落地] AI 管控平面 Phase 1–3（Scoped Agent Key · 7 层风控 · Kill Switch · HITL · 审计归因 · MCP · 双端 `/ai` 界面）与深度 Review 加固**
   - 后端：`backend/app/models/ai.py`、`core/ai_auth.py`（`stk_agent_<8hex>.<secret>` + HMAC-SHA256 哈希、`0o600` 原子落盘与写失败回滚）、`core/auth.py`（`AuthPrincipal`、`owner`/`agent` 分桶 429 限流、`require_owner` / `require_scope`）、`engine/ai_audit.py`（SQLite WAL + `_write_tx()` + 提案 `PENDING -> EXECUTING` 原子抢占 + `realized_pnl_usd` 归因）、`engine/ai_guard.py`（Kill Switch + 3-state Circuit Breaker + 7 层 FX 未知币种 fail-closed 护栏 + 挂单敞口预扣 + `quote_ref_price` 漂移检测）、`trigger_service.py`（闭市不吞基准、持仓算量、`HALF_OPEN` 拦截与同 Key OCO）、`mcp_server.py`（MCP 2024-11-05 stdio Server，9 个受控工具 + 路径穿越/HTTP 错误防护）及 `/ws` Origin CSWSH 防护、异步鉴权与私密广播隔离；
   - 前端：`frontend/src/pages/{,mobile/}AiControlPage(.mobile).tsx`（移动滚动 + ErrorBoundary）、`components/AiControl/*`（含 Kill Switch 解锁二次确认、Agent Key 策略编辑、`0` 阈值精确解析、移动审计卡片、暗黑主题适配）、`worker/marketDataWorker.ts` 放行 `TRIGGER_FIRED` & `AI_*` 实时推送 + `AdaptiveLayout.tsx` 15s 可见性兜底同步、`store/aiControlStore.ts`（并发提案锁、epoch 防竞态、仅 RAM 一次秘钥）与 `OpenOrders`/`TriggerList`/`OrdersPage`（来源筛选、详情归因与 CSV）；
   - 测试与巡检：后端回归扩展至 `460 passed, 1 skipped`（含二轮深度 Review 并发/风控/零价/Trigger/BarCache/堆栈脱敏回归），前端 `19 files / 172 passed`，`scripts/prod_audit.py` 扩展 `/api/ai/*` 门禁、`model-context` 鉴权与无效 Agent Key `401` 巡检。
8. **[已落地] 全栈深度 Review 二轮并发、风控与行情一致性加固（2026-12-13）**
   - 引擎与缓存：`alpaca_broker.py` & `portfolio_ledger.py` & `matching_engine.py` 忽略 `last <= 0` 无成交盘口、`reset()` 检查 HTTP >= 400 并锁保护时钟/历史缓存、`submit_order` 按市场最小跳动舍入、`order_attribution_context` 同步传递虚拟撮合归因；`market_router.py` `ord_` 虚拟单号优先本地查询；`bar_cache.py` 分离 RAM `_order` 与磁盘历史 `_hist_order` 索引；`alpaca_market_feed.py` `_snapshot_ctx()` 保护 `daily_stats` 并发读写（兼容 `__new__` 单测桩）并收敛非美股 Yahoo 深史探测上限。
   - AI 风控、Trigger 与路由：`AiRiskGuard.key_lock` 串行化同 Key 并发下单/建触发器/审批；`ai_guard.py` 统一 `_open_order_reservations`（`quote_fn` 跨标的估值）与 `_capital_check_error` 对齐 `TriggerCreateRequest` / `check_trigger_execution`（含 `allow_margin=false` `percent BUY`、整手、做空敞口与 `reset_circuit` 净值重基）；`ai_audit.py` 提供 `get_order_attributions_for` 批量查询并精准限定 `max_orders_per_hour`/冷却计量范围；`trigger_service.py` `REJECTED` 标记 `failed` 且保留 OCO 兄弟；`routes.py` 引用计数 `_acquire_in_flight`、`model-context` `portfolio:read` 隔离、`get_order_attributions_for` 批量查询及全市场 `feed.activate`；`main.py` / `websocket_manager.py` 增加 `exc_info` 脱敏、`/ws` 握手末期 Key 复核及慢消费者 `close()`。
   - 前端与部署运维：`GlobalCommandPalette.tsx` 恢复主题快捷键标注、`OrdersPage.mobile.tsx` `useCallback` 稳定源筛选、`marketDataWorker.ts` 追踪清理重连定时器、`AgentKeysManager.tsx` 校验 `max_position_pct`、CI/生产切换至 UpCloud 芝加哥 `upcloud-2c4-us`（`scripts/prod_audit.py` 自适应 `/etc/schwab-trader.env` 与 `/opt/schwab-trader/.env`）。
9. **[已落地] 前端 `awesome-ui-kit` UI 组件化重构、视觉升级与 SPA 防陈旧缓存（2026-12-16）**
   - 设计系统原语 (`frontend/src/components/ui/*`)：新增 Token-Native 原语层 `SurfaceCard`、`StatusPill`、`AiSourceTag`、`MarketBadge`、`StatTile`、`PageHeader`、`SectionHeader`、`SegmentedTabs`、`SearchInput` 与 `ModalDrawer`（无障碍 `Escape`/ARIA 对话框 + `tablist`），并从 `awesome-ui` 补齐 `AgentStepTimeline` 与 `ToolCallBadge`（共 13 原语），消除各页面 `!important` 与内联紫色 `AI` 标签重复代码；
   - 视觉体系与导航打磨：将 `tokens.css` 字体对齐 `Inter` / `JetBrains Mono`、升级圆角层级（`--radius-lg: 14px`、`--radius-xl: 18px`、`--radius-2xl: 24px`）与 Obsidian Slate Dark / Porcelain Atelier Light 高对比层次感；`.app-container` 与 `MobileLayout` 增加极微顶部光晕，全局 `.card` 与 Overview Hero 升级高光渐变，`TopNav` 胶囊导航增加路由图标与发光激活态，`DesktopLayout` / `MobileHeader` 统一 34px 控件高度与渐变品牌徽章，同时完成 `Watchlist` / `OrderBook` / `TradePage` 细节净化；
   - 页面级全面组件化 & 缓存修复：完成总览、市场、双端订单、钱包、设置与双端 `/ai` 控制台改造；后端 `main.py` 新增 `_spa_cache_headers` 与 `spa_404_fallback` 修复，保证 `index.html` 发送 `no-cache, no-store, must-revalidate`、`assets/*` 发送 `max-age=31536000, immutable` 且缺失 `/assets/*` 返回 JSON 404；
   - 验证结果：新增 `frontend/src/components/ui/ui.test.tsx`（7 项）与 `test_spa_cache_headers_and_missing_asset_404`，前端 `tsc` 0 错、Vitest **`20 files / 179 passed`**、Vite 构建通过；后端 `pytest` **`461 passed, 1 skipped`**。
10. **[已落地] SPA 新版本零入侵探测与底部更新提示条（2026-12-16）**
    - 构建清单与编译指纹（`frontend/vite.config.ts` + `src/vite-env.d.ts`）：新增 `enforce: 'post'` 构建插件 `emitVersionManifestPlugin`，仅在主包生成 `dist/version.json`（含 `buildId`/`commit`/`builtAt`，跳过 Worker 二次构建），并将 `__APP_BUILD_ID__` / `__APP_COMMIT__` 编译注入前端 bundle（开发/单测态 `'dev'`/`'test-build'` 静默关闭）；
    - 服务端防缓存路由（`backend/app/main.py`）：新增 `@app.get("/version.json")` 并与 HTML 一同强制下发 `Cache-Control: no-cache, no-store, must-revalidate`、`Pragma: no-cache`、`Expires: 0`，禁止缺失 `/version.json` 回退成 HTML 200；
    - 三路感知 + 底部悬浮提示条（`src/utils/versionCheck.ts`、`src/store/marketStore.ts`、`src/components/VersionUpdateBanner/`、`src/App.tsx`）：通过“首屏 3s + 切回标签页/窗口聚焦 + WS 断线重连（`app:ws-reconnected`）+ 5 分钟可见周期 + Vite 原生 `vite:preloadError` 兜底”及时发现新版；底部毛玻璃提示条常驻提示「立即刷新 / 稍后」（同版本忽略不打扰、更新迭代自动唤醒），已覆盖桌面与移动端并附 `versionCheck.test.ts` / `VersionUpdateBanner.test.tsx` / `prod_audit.py` 线上 `/version.json` 巡检。
11. **[已落地] 加密货币 10–16+ 年全史走势图与深史分页（2026-12-17）**
    - 五层多源全史日K 拼接 (`backend/app/adapters/crypto_history_adapter.py` + `crypto_feed.py`)：破解此前加密货币 `1d` 被 Coinbase `600` 根 (~1.6 年) 截断、`1wk` 被 Yahoo `10y` 截断、`1mo` 漏失早期历史且 `SUI-USD` 缺失的问题；并发拉取 Yahoo/Bitfinex 并在 `7.5s` 软截止内按精度由低到高依次融合 **CoinCodex（如 `BTC` `2010-07-17` 起 16.4 年、`LTC/XRP/DOGE` 2013 起 13+ 年、`ETH` `2015-08-03` 起 11.4 年）→ Bitstamp（`end_ts` 倒序回溯 `BTC` `2011-08-18`、`XRP` `2016-12-16` 真实交易所 OHLCV）→ Bitfinex v2（5,000 根/次 `1D`/`4H`/`1H` 与 `11010` 退避守卫）→ Yahoo（`period1=0` 含 `SUI20947-USD`）→ Coinbase 现网实时尾盘**，并将 `1wk`/`1mo` 由完整 UTC 日线确定性聚合（含跨 `$0.01`/`$1` 精度保留），同时在 `/api/health` (`feeds.crypto.archive`) 暴露归档源退避/错误计数；
    - 增量档案缓存与分版隔离 (`bar_cache.py` + `crypto_feed.py`)：`CryptoFeedService` 启用 `CRYPTO_BAR_CACHE_VERSION = 5` 自动淘汰磁盘旧版截断缓存（不影响美/港/日/A 股既有深史缓存），并以 7 天 TTL `1d_archive` + 30 天轻量增量尾盘刷新（含 Yahoo `SUI20947-USD` 别名）避免高频重复拉取第三方全史；对 `4h`/`1h` 深史分段接入 Bitfinex `5,000` 根窗口级（`sort=-1` 紧贴游标）内存切片缓存，并在不足整页时无缝衔接 Coinbase/Yahoo 直抵 `2013-01`/`2013-03`；
    - 前端全景缩放、SWR 全史防裁与实时月K 修边 (`PriceChart.tsx` + `services/klineMerge.ts` + `prod_audit.py`)：新增 `computeFitMinBarSpacing()` 允许 `fitFullSpan()` 动态下探至 `0.05px/bar` 让 6,000+ 根 `16.4` 年日K 一屏尽览；对 `1d`/`1wk`/`1mo` 与 `CRYPTO 4h` 将 SWR 缓存上限放宽至 `25,000` 根、`MAX_SEGMENT_ENTRIES = 180` 防切页丢失历史与段缓存抖动；CRYPTO `4h` 自动预取预算升至 `80` 页；`SEGMENT_URL_CACHE_KEY_VERSION` 升至 `5` 绕过旧边缘空段；`applyRealtimeTick`/`applyRealtimeBar` 共用 `isSameMonthlyCandle()` 精确处理 28–31 天各市场时区月K 跳动；后端 `467 passed`（2 skipped：Alpaca key 未配与当前 HK 交易时段）、前端 `tsc` 0 错 + Vitest `22 files / 187 passed`、`prod_audit.py` 新增 `BTC-USD 1d/1wk/1mo` 与 `ETH-USD 1d` 10–14+ 年校验。

### 远期扩展规划（非阻塞）

1. **AI 管控平面 Phase 4（南向 LLM 研判副驾）**：详参 [`docs/AI-CONTROL-PLANE.md`](./AI-CONTROL-PLANE.md) §8 —— 按需通过 `AI_GATEWAY_BASE_URL` / `AI_GATEWAY_API_KEY` 接入上游 OpenAI 兼容网关。
2. **多市场年度官方休市日历**：`backend/app/core/markets.py` 当前按当地工作日结合上游行情/喂价新鲜度运作，特意跳过易漂移的硬编码节假日表；后续如有稳定官方节假日源可再接入。
3. **CI 端到端 Playwright 冒烟**：可在 `--sim` 模式下扩展桌面+移动双视口浏览器冒烟门禁（`marketStore.test.ts` 无 `Worker` 时降级直连已在单测覆盖）。
4. **Schwab OAuth 2.0 & `SchwabLiveBroker`**：`SchwabDataAdapter` 已有解析层，接入实盘前按 `BaseBroker` 契约补全 OAuth refresh 与 live 执行实现。
