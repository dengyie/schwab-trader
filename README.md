<!-- markdownlint-disable-file MD033 MD045 -->
<div align="center">

# Schwab Trader Hub

**Multi-Market Paper Trading Hub (US · HK · JP · CN · 24/7 Crypto), Real-Time Telemetry & Quantitative Model Gateway**

[![License](https://img.shields.io/badge/license-MIT-green.svg?style=flat-square)](LICENSE)
[![Python Version](https://img.shields.io/badge/Python-3.11+-3776AB.svg?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![Frontend](https://img.shields.io/badge/Frontend-React_18_%7C_TypeScript_%7C_Vite-61DAFB.svg?style=flat-square&logo=react&logoColor=white)](frontend/)
[![Charts](https://img.shields.io/badge/Charts-TradingView_Lightweight_Charts-blue.svg?style=flat-square)](https://tradingview.github.io/lightweight-charts/)
[![Architecture](https://img.shields.io/badge/Architecture-Full--Duplex_WebSocket_%7C_Multi--Market_Router-orange.svg?style=flat-square)](docs/DEVELOPMENT.md)
[![Dev Guide](https://img.shields.io/badge/Docs-DEVELOPMENT.md-blueviolet.svg?style=flat-square)](docs/DEVELOPMENT.md)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Development Guide](./docs/DEVELOPMENT.md) · [Core Features](#core-features) · [Architecture](#system-architecture) · [Quick Start](#quick-start) · [Trading & Quant](#paper-trading--quant-model-integration) · [Testing](#testing--quality-assurance)

<br>

<p align="center">
  <b>Unified multi-market paper & simulated execution across US Equities, HKEX, TSE, China A-Shares, and 24/7 Spot Crypto.</b><br>
  Engineered with FastAPI async WebSockets (25 FPS quote conflation), TradingView Lightweight Charts with deep cursor pagination, a Web Worker order-book engine, and deterministic virtual/paper order routing (`AlpacaPaperBroker` + `VirtualMatchingEngine`).<br>
  Includes a global multi-market Overview dashboard, Coinbase Exchange L2 depth & live tape for crypto, Yahoo/DefeatBeta historical fallbacks, and structured LLM tool-calling contexts.
</p>

</div>

---

## Motivation & Architecture Comparison

When developing algorithmic models, AI trading agents, or intraday execution strategies, quants and developers often struggle with expensive live-trading mistakes, strict broker rate-limit bans, erratic tick streams, and data formats incompatible with modern LLMs:

| Evaluation Dimension | Schwab Trader Hub Platform | Static Backtesting Scripts | Closed-Source Paper Platforms |
| :--- | :--- | :--- | :--- |
| **Market Perception** | Native TradingView charts, dynamic position cost lines, real-time PnL, and live order books | Post-hoc static plot generation; cannot experience dynamic spreads or book depth | Outdated desktop UIs lacking responsive modern web interfaces |
| **Matching & Ledger** | Local virtual matching state machine with realistic Ask/Bid slippage and buying-power validation | Unrealistic execution assumptions ignoring order-book liquidity dynamics | Opaque proprietary ledgers preventing custom initial capital or rules |
| **Data Stream Hygiene**| Full-duplex WebSocket channel with de-duplicated subscriptions and auto-reconnect | Aggressive REST polling that quickly triggers strict broker IP bans | Requires external proprietary proxy relays with privacy risks |
| **AI & Quant Readiness**| Native Pandas/Polars matrix exports and standardized JSON contexts for LLM Tool-Calling | Fragmented indicator calculations requiring custom data munging pipelines | Closed ecosystems with difficult data extraction pipelines |
| **Live Broker Migration**| Clean `BaseBroker` abstraction enabling seamless transition to Charles Schwab live API | Paper trading logic coupled tightly to mock fixtures, requiring complete rewrites | Vendor locked into specific paid brokerage partners |

---

## Core Features

| Module | Feature Highlight | Technical Implementation & Advantage |
| :--- | :--- | :--- |
| **Sub-Millisecond Charts** | TradingView Lightweight Charts| Renders real-time minute and daily bars with dynamic position cost line overlays and floating PnL synchronization. |
| **Full-Duplex Streamer** | High-throughput WebSocket | FastAPI backend provides native WebSockets pushing Level 1 quotes, tick streams, and automated self-healing reconnections. |
| **Virtual Matching Engine**| Realistic ledger accounting | Executes market orders against real-time Ask/Bid quotes, supports Limit and Stop orders, and enforces strict buying-power guards. |
| **AI Model Context** | LLM Tool-Calling interface | Dedicated `/api/market/model-context` endpoint outputs real-time quotes, technical indicators (RSI/SMA), and positions in clean JSON. |
| **AI Control Plane & MCP** | Scoped Agent Keys · HITL · Kill Switch | Issues scoped `stk_agent_...` keys protected by a 7-layer FX-normalized USD risk guard, 3-state circuit breaker, SQLite WAL audit attribution, Desktop/Mobile `/ai` console, and stdio MCP server (`app.mcp_server`). |
| **Time-Series Matrix** | Quant pipeline exports | `ModelFeatureExporter` transforms raw bars and order-book snapshots directly into Pandas or Polars DataFrame matrices. |
| **Multi-Market Support** | US · HK · JP · CN · CRYPTO | Enforces per-market tick tiers, board lots, `T+0`/`T+1` settlement, CN price limits (`±10%`/`±20%`), and 8-decimal fractional crypto quantities via `markets.py`. |
| **Deep Historical K-Lines** | Uncapped cursor paging | Combines tiered `BarCache` (disk-only history segments), Yahoo v8 (`59d` ceiling), Alpaca IEX REST backfill (`2016+`), and DuckDB DefeatBeta Parquet daily fallback. |
| **24/7 Crypto & Global Overview** | Coinbase L2 + Candles + Macro | Dedicated `CryptoFeedService` for Coinbase Exchange L2 depth, live tape, native `/candles` OHLCV (with Yahoo fallback), and CoinGecko/Fear & Greed macro + 12 global indices. |
| **Server-Side Price Triggers** | Persistent background execution | `TriggerService` persists conditional and OCO TP/SL triggers in `triggers.json`, evaluates live ticks 24/7 across active feeds, and pushes `TRIGGER_FIRED` events over WS. |
| **Broker Abstraction Layer** | Multi-engine routing | `MarketRouterBroker` routes US to `AlpacaPaperBroker` and non-US/Crypto to `VirtualMatchingEngine` with unified FX conversion and union-grid equity history. |
| **Full-Stack Documentation & Tests** | See [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) | Automated `pytest` backend suite (`backend/tests/`) and Vitest + TypeScript frontend checks (`frontend/src/**/*.test.ts`). |

---

## System Architecture

```text
┌────────────────────────────────────────────────────────────────────────┐
│                     Trading Dashboard (React 18 + Vite)                │
│  ├─ TradingView Lightweight Charts (Bars · Depth · Dynamic Cost Line)  │
│  ├─ Floating PnL Calculator · Equity Curve · Instant Order Entry Panel │
│  └─ WebSocket Client (Real-time telemetry and order execution reports) │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ Local Full-Duplex WebSocket (ws://127.0.0.1:8000/ws)
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│               Backend Gateway (FastAPI Async Microservice)             │
│  ┌──────────────────────┐ ┌──────────────────────┐ ┌────────────────┐  │
│  │ Virtual Matcher      │ │ Market Data Streamer │ │ Model Context  │  │
│  │ • Position & PnL     │ │ WebSocket Streamer   │ │ • RSI/SMA Hub  │  │
│  │ • Limit/Stop Orders  │ │ • Level 1 Quotes     │ │ • LLM JSON API │  │
│  │ • Slippage Guard     │ │ • 1m / Daily Bars    │ │ • Polars Matrix│  │
│  └──────────┬───────────┘ └──────────┬───────────┘ └────────┬───────┘  │
│             │                        │                      │          │
│             ▼                        ▼                      ▼          │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │           Unified Broker & Market Data Adapter Architecture      │  │
│  │  BaseBroker · AlpacaMarketFeedService · YahooFinanceAdapter      │  │
│  └──────────────────────────────────┬───────────────────────────────┘  │
└─────────────────────────────────────┼──────────────────────────────────┘
                                      │ Inbound Market Data & Outbound Live Orders
        ┌─────────────────────────────┴─────────────────────────────┐
        ▼                                                           ▼
┌────────────────────────────────┐          ┌────────────────────────────────┐
│   Charles Schwab Brokerage     │          │   Alpaca / Yahoo Finance       │
│   OAuth 2.0 · Live Trading API │          │   Multi-Market Data Streaming  │
└────────────────────────────────┘          └────────────────────────────────┘
```

---

## Quick Start

### 1. Automated Launch

The repository includes an all-in-one startup script that checks environments and initializes services:

```bash
# Clone the repository
git clone https://github.com/dengyie/schwab-trader.git
cd schwab-trader

# Run the automated launch script — sim mode by default (synthetic quotes,
# in-process virtual broker, no Alpaca session, login token: local-dev-token)
./start.sh

# Real Alpaca IEX stream + paper-trading account
# (credentials from ALPACA_API_KEY/ALPACA_API_SECRET/ADMIN_TOKEN, or
#  ~/.config/schwab-trader/prod.env). Stop the production service first:
# two processes sharing one key evict each other's stream every few seconds.
./start.sh --real
```

### 2. Manual Launch

#### Backend Service

Requirements: **Python 3.11+**:

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Sim mode needs no credentials; without these the app refuses to boot in
# alpaca mode (it would have nothing to authenticate with).
export MARKET_DATA_PROVIDER=simulation BROKER_PROVIDER=virtual ADMIN_TOKEN=local-dev-token

# Start FastAPI server on 127.0.0.1:8000
uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
```

#### Frontend Dashboard

Requirements: **Node.js 20+**:

```bash
cd frontend
npm install

# Start Vite development server on http://127.0.0.1:5173
npm run dev
```

Once running:
- **Trading Dashboard**: `http://127.0.0.1:5173`
- **Interactive API Documentation (Swagger)**: `http://127.0.0.1:8000/docs`
- **WebSocket Streaming Channel**: `ws://127.0.0.1:8000/ws`

---

## Paper Trading & Quant Model Integration

### 1. Virtual Trading Operations

- **Initial Capital**: Initialized with **$10,000.00** in virtual buying power, resettable via the top navigation bar.
- **Market Orders**: Fills immediately at the real-time Ask for buys and Bid for sells, accounting for live slippage.
- **Dynamic Cost Line**: Opening a position projects a blue weighted average cost line across TradingView charts, updating alongside floating PnL.
- **Limit, Stop & Server Triggers**: Supports Limit/Stop orders plus persistent server-managed conditional & OCO TP/SL triggers (`/api/triggers`) synced via WebSocket.

### 2. AI Agent & Quantitative Modeling

Query `GET /api/market/model-context?symbol=SPY` to retrieve structured market context:

```json
{
  "symbol": "SPY",
  "real_time_quote": {
    "bid": 585.45,
    "ask": 585.55,
    "last": 585.50,
    "spread": 0.10
  },
  "technical_indicators": {
    "latest_close": 585.50,
    "rsi_14": 56.42,
    "sma_20": 584.20,
    "trend": "BULLISH"
  },
  "current_position": {
    "shares": 10,
    "avg_cost": 580.00,
    "unrealized_pnl": 55.00,
    "unrealized_pnl_pct": 0.95
  }
}
```

- **LLM Agent Tool-Calling**: Formatted as a standard tool return, enabling coding or autonomous agents to evaluate trends and execute orders.
- **Time-Series Deep Learning (LSTM / XGBoost)**: Call `ModelFeatureExporter.to_records(bars)` in Python to export structured feature matrices into Pandas or Polars DataFrames.

### 3. Transition to Charles Schwab Live Trading

Once trading strategies have been validated:
1. Provide your `SCHWAB_APP_KEY` and `SCHWAB_APP_SECRET` in environment variables or `backend/app/core/config.py`;
2. The core system abstracts trading operations under `BaseBroker`. Replace `VirtualBroker` with `SchwabLiveBroker` to direct buy and sell orders straight to Charles Schwab endpoints.

---

## Testing & Quality Assurance

The repository includes comprehensive automated test suites covering matching algorithms, WebSocket scrubbing, and edge cases:

```bash
# 1. Run backend test suite (offline simulation + virtual broker mode)
cd backend
MARKET_DATA_PROVIDER=simulation BROKER_PROVIDER=virtual FX_ENABLED=0 INTL_MARKET_DATA=0 STATE_DIR=off \
  .venv/bin/python -m pytest -q

# 2. Run frontend TypeScript check and Vitest suite
cd ../frontend
npx tsc --noEmit && npm test -- --run
```

> For full architecture diagrams, multi-market rules, API/WebSocket contracts, CI/CD deployment, and current code-review findings, see **[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)** and **[docs/AI-CONTROL-PLANE.md](./docs/AI-CONTROL-PLANE.md)**.

Test coverage includes:
- Virtual ledger calculations and weighted average cost tracking (Buy, Partial Sell, Close, PnL);
- Limit order and stop-loss order matching state machines;
- Buying power verification and overdraft rejection;
- Charles Schwab streamer frame decoding and REST historical bar aggregation;
- Sensitive credential scrubbing in WebSocket connection URLs.

---

## Contributing & License

Contributions are welcome. Please ensure all tests pass prior to submitting changes:

```bash
cd backend && MARKET_DATA_PROVIDER=simulation BROKER_PROVIDER=virtual FX_ENABLED=0 INTL_MARKET_DATA=0 STATE_DIR=off .venv/bin/python -m pytest -q && cd ../frontend && npx tsc --noEmit && npm test -- --run
```

Licensed under the [MIT License](LICENSE).
