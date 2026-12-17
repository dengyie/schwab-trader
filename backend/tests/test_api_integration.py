"""
Integration tests for FastAPI REST endpoints and WebSocket communication flow.
"""
import os
import time
import pytest

# Enforce virtual matching engine and local simulated feed during integration unit testing
os.environ["BROKER_PROVIDER"] = "virtual"
os.environ["MARKET_DATA_PROVIDER"] = "simulation"

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from app.core.config import settings
from app import main
from app.main import app, ledger, virtual_engine

# Pin a deterministic token for the test session (settings are read from env at import).
settings.admin_token = "test-token"
AUTH = {"X-Auth-Token": "test-token"}


@pytest.fixture(autouse=True)
def reset_state():
    """Reset ledger, orders and auth-failure state before each test."""
    ledger.reset(10000.0)
    virtual_engine.orders.clear()
    # The per-IP failure table is module state: 401s from one test must not
    # bleed into the next and trip the 429 budget (limit is 8/min).
    from app.core import auth as _auth
    _auth._auth_failures.clear()


def test_health_endpoint():
    with TestClient(app) as client:
        resp = client.get("/api/health")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"


def test_unprefixed_health_probe_is_json_not_spa():
    """``/health`` must answer JSON.

    Regression guard: the SPA catch-all used to answer ``/health`` with
    ``index.html`` and a 200, so any external monitor reading that path saw
    "healthy" even while the API was broken. The unprefixed probe now mirrors
    ``/api/health``.
    """
    with TestClient(app) as client:
        resp = client.get("/health")
        assert resp.status_code == 200
        assert resp.headers.get("content-type", "").startswith("application/json")
        data = resp.json()
        assert data["status"] == "ok"
        assert data["service"] == "schwab-trader-hub"
        assert "markets" in data


def test_protected_endpoints_require_token():
    with TestClient(app) as client:
        assert client.get("/api/portfolio").status_code == 401
        assert client.get("/api/portfolio", headers={"X-Auth-Token": "wrong"}).status_code == 401
        assert client.post("/api/portfolio/reset", json={}).status_code == 401
        assert client.get("/api/auth/verify").status_code == 401
        assert client.get("/api/auth/verify", headers={"X-Auth-Token": "wrong"}).status_code == 401
        assert client.get("/api/auth/verify", headers=AUTH).status_code == 200
        assert client.get("/api/portfolio", headers=AUTH).status_code == 200


def test_market_endpoints():
    with TestClient(app) as client:
        # 1. Historical bars
        resp_bars = client.get("/api/market/bars?symbol=SPY", headers=AUTH)
        assert resp_bars.status_code == 200
        bars = resp_bars.json()
        assert isinstance(bars, list)
        assert len(bars) > 0
        assert "close" in bars[0]
        assert "time" in bars[0]

        # Unsupported timeframe must be rejected, never silently substituted.
        assert client.get("/api/market/bars?symbol=SPY&timeframe=bogus", headers=AUTH).status_code == 400

        # Long-horizon timeframes are first-class: weekly/monthly candles are
        # how the chart reaches one year, five years and all history.
        for tf in ("1wk", "1mo"):
            r = client.get(f"/api/market/bars?symbol=SPY&timeframe={tf}", headers=AUTH)
            assert r.status_code == 200, (tf, r.status_code)
            assert isinstance(r.json(), list)

        # The lowercase trap: "1M" must resolve to the 1-minute key, not fail.
        r = client.get("/api/market/bars?symbol=SPY&timeframe=1M", headers=AUTH)
        assert r.status_code == 200

        # 4b. Tickers carry a body-hash ETag. The SIM feed stamps every quote
        # with a fresh timestamp, so consecutive renders legitimately differ
        # (200); the 304 path itself is pinned by the stub-feed test below.
        r1 = client.get("/api/market/tickers?market=US", headers=AUTH)
        assert r1.status_code == 200
        etag = r1.headers.get("etag")
        assert etag and etag.startswith('W/"tickers-US-')

        # 2. Latest quote
        resp_quote = client.get("/api/market/quote?symbol=SPY", headers=AUTH)
        assert resp_quote.status_code == 200
        quote = resp_quote.json()
        assert quote["symbol"] == "SPY"
        assert quote["bid"] > 0
        assert quote["ask"] >= quote["bid"]

        # 3. Model feature and Agent context
        resp_ctx = client.get("/api/market/model-context?symbol=SPY", headers=AUTH)
        assert resp_ctx.status_code == 200
        ctx = resp_ctx.json()
        assert ctx["symbol"] == "SPY"
        assert "technical_indicators" in ctx
        assert "real_time_quote" in ctx


def test_market_clock_endpoint():
    """Session clock endpoint: auth-gated; per-market clocks are computed
    locally, so every supported market answers instead of a 503."""
    with TestClient(app) as client:
        assert client.get("/api/market/clock").status_code == 401
        data = client.get("/api/market/clock", headers=AUTH).json()
        assert data["market"] == "US"
        assert isinstance(data["is_open"], bool)
        assert data["session"] in ("open", "break", "pre", "closed")
        hk = client.get("/api/market/clock?market=HK", headers=AUTH).json()
        assert hk["market"] == "HK"
        assert hk["currency"] == "HKD"
        # Unknown market is a 400, never a fabricated session state
        assert client.get("/api/market/clock?market=XX", headers=AUTH).status_code == 400
        # /api/markets catalog is present and self-consistent
        markets = client.get("/api/markets", headers=AUTH).json()
        codes = [m["code"] for m in markets["markets"]]
        assert "US" in codes and "HK" in codes and "JP" in codes and "CN" in codes


def test_order_submission_and_portfolio_rest():
    with TestClient(app) as client:
        # Initial portfolio check
        p_init = client.get("/api/portfolio", headers=AUTH).json()
        assert p_init["cash"] == 10000.0

        # Submit market buy for 5 shares of SPY
        order_payload = {
            "symbol": "SPY",
            "side": "BUY",
            "order_type": "MARKET",
            "quantity": 5
        }
        resp_order = client.post("/api/orders", json=order_payload, headers=AUTH)
        assert resp_order.status_code == 200
        order_data = resp_order.json()
        assert order_data["status"] == "FILLED"
        assert order_data["filled_quantity"] == 5

        # Check portfolio update
        p_updated = client.get("/api/portfolio", headers=AUTH).json()
        assert p_updated["cash"] < 10000.0
        assert "SPY" in p_updated["positions"]
        assert p_updated["positions"]["SPY"]["quantity"] == 5

        # Submit limit sell above market price
        limit_order_payload = {
            "symbol": "SPY",
            "side": "SELL",
            "order_type": "LIMIT",
            "quantity": 2,
            "price": 999.0
        }
        resp_limit = client.post("/api/orders", json=limit_order_payload, headers=AUTH)
        assert resp_limit.status_code == 200
        limit_data = resp_limit.json()
        assert limit_data["status"] == "PENDING"

        # Cancel limit order
        cancel_resp = client.delete(f"/api/orders/{limit_data['order_id']}", headers=AUTH)
        assert cancel_resp.status_code == 200
        assert cancel_resp.json()["status"] == "CANCELLED"


def test_websocket_auth_frame_then_order_flow():
    """Current client path: no token in the URL, AUTH sent as the first frame."""
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as websocket:
            websocket.send_json({"action": "AUTH", "token": "test-token"})

            init_msg = websocket.receive_json()
            assert init_msg["type"] == "PORTFOLIO_SNAPSHOT"
            assert "cash" in init_msg["data"]

            # Ping Pong test
            websocket.send_json({"action": "PING"})
            pong_msg = websocket.receive_json()
            assert pong_msg["type"] == "PONG"

            # Order submission over the socket was removed (2026-11-20 review
            # P3): the path bypassed client_order_id idempotency, the TIF
            # plumb and pydantic validation that POST /api/orders grew, and
            # no frontend caller ever used it. A stale client must see the
            # reason, not a silent no-op or a second unguarded entry point.
            websocket.send_json({
                "action": "SUBMIT_ORDER",
                "symbol": "AAPL", "side": "BUY", "order_type": "MARKET",
                "quantity": 2,
            })
            ord_res = websocket.receive_json()
            assert ord_res["type"] == "ORDER_ERROR"
            assert "POST /api/orders" in ord_res["error"]


def test_websocket_legacy_query_token_still_accepted():
    """A tab holding a pre-deploy bundle connects with ?token= and must not break."""
    with TestClient(app) as client:
        with client.websocket_connect("/ws?token=test-token") as websocket:
            init_msg = websocket.receive_json()
            assert init_msg["type"] == "PORTFOLIO_SNAPSHOT"

            websocket.send_json({"action": "PING"})
            assert websocket.receive_json()["type"] == "PONG"


def _rejected_code(client, path: str, frames: list[dict] | None = None) -> int:
    """Wait for the server to hang up and report the close code it chose."""
    with client.websocket_connect(path) as websocket:
        for frame in frames or []:
            websocket.send_json(frame)
        with pytest.raises(WebSocketDisconnect) as excinfo:
            websocket.receive_json()
    return excinfo.value.code


def test_websocket_rejects_wrong_auth_frame():
    with TestClient(app) as client:
        assert _rejected_code(client, "/ws", [{"action": "AUTH", "token": "wrong"}]) == 4401


def test_websocket_rejects_wrong_query_token():
    with TestClient(app) as client:
        assert _rejected_code(client, "/ws?token=wrong") == 4401


def test_websocket_rejects_unauthenticated_handshake(monkeypatch):
    """No query token and no AUTH frame: the server must time out and close 4401."""
    monkeypatch.setattr(main, "WS_AUTH_TIMEOUT_SEC", 0.2)
    with TestClient(app) as client:
        assert _rejected_code(client, "/ws") == 4401


def test_websocket_survives_malformed_frames():
    """Garbage in the stream must not kill a session that already authenticated."""
    with TestClient(app) as client:
        with client.websocket_connect("/ws?token=test-token") as websocket:
            assert websocket.receive_json()["type"] == "PORTFOLIO_SNAPSHOT"

            websocket.send_text("not json at all")
            websocket.send_json(["a", "list"])          # JSON, but not an object
            websocket.send_json({"action": "SUBSCRIBE", "symbol": "../../etc"})
            assert websocket.receive_json()["type"] == "SUBSCRIBE_ERROR"

            websocket.send_json({"action": "PING"})
            pong_msg = websocket.receive_json()
            assert pong_msg["type"] == "PONG"


def test_multi_market_catalog_and_rules():
    """Multi-market endpoints: catalog, per-market tickers, symbol routing and
    exchange rule enforcement on the order API (no network in offline mode)."""
    with TestClient(app) as client:
        # Catalog is self-consistent for all five markets.
        markets = client.get("/api/markets", headers=AUTH).json()
        by_code = {m["code"]: m for m in markets["markets"]}
        assert set(by_code) == {"US", "HK", "JP", "CN", "CRYPTO"}
        assert by_code["CRYPTO"]["is_24_7"] is True
        assert by_code["CRYPTO"]["supports_fractional"] is True
        assert by_code["HK"]["currency"] == "HKD"
        assert by_code["HK"]["lot_size"] == 100
        assert by_code["CN"]["settlement"] == "T+1"
        assert by_code["JP"]["suffix"] == ".T"
        assert "base_currency" in markets
        assert markets["fx_rates"]["USD"] == 1.0

        # Fractional crypto order resolves cleanly and stays valid 24/7.
        crypto_ord = client.post("/api/orders", json={
            "symbol": "BTC/USD",
            "side": "BUY",
            "order_type": "LIMIT",
            "quantity": 0.025,
            "price": 50000.0,
        }, headers=AUTH)
        assert crypto_ord.status_code == 200
        c_body = crypto_ord.json()
        assert c_body["symbol"] == "BTC-USD"
        assert c_body["market"] == "CRYPTO"
        assert c_body["quantity"] == 0.025

        # International tickers are served (empty offline, never a crash).
        hk_tickers = client.get("/api/market/tickers?market=HK", headers=AUTH)
        assert hk_tickers.status_code == 200
        assert isinstance(hk_tickers.json(), list)
        assert client.get("/api/market/tickers?market=XX", headers=AUTH).status_code == 400

        # Bare numeric symbols resolve with the market hint.
        order = client.post("/api/orders", json={
            "symbol": "0700",
            "market": "HK",
            "side": "BUY",
            "order_type": "LIMIT",
            "quantity": 100,
            "price": 400.0,
        }, headers=AUTH)
        assert order.status_code == 200
        body = order.json()
        assert body["symbol"] == "0700.HK"
        assert body["market"] == "HK"
        assert body["currency"] == "HKD"

        # A-share board lot is enforced server-side.
        bad_lot = client.post("/api/orders", json={
            "symbol": "600519.SS",
            "side": "BUY",
            "order_type": "LIMIT",
            "quantity": 150,
            "price": 1450.0,
        }, headers=AUTH)
        assert bad_lot.status_code == 400
        assert "multiple of 100" in bad_lot.json()["detail"]

        # Non-numeric tickers and nonsense are rejected, not sent upstream.
        assert client.post("/api/orders", json={
            "symbol": "../../etc", "side": "BUY", "order_type": "MARKET", "quantity": 1
        }, headers=AUTH).status_code == 400

        # Portfolio reports the base currency and FX rates.
        portfolio = client.get("/api/portfolio", headers=AUTH).json()
        assert portfolio["base_currency"] == "USD"
        assert "fx_rates" in portfolio
        assert "USD" in portfolio["fx_rates"]


# -- /api/market/bars HTTP caching -----------------------------------------
class _StubBarsFeed:
    """Feed double that reports exactly the freshness the API should encode."""

    def __init__(self, bars, fetched_at):
        self._bars = bars
        self._fetched_at = fetched_at

    def get_bars_with_meta(self, symbol, timeframe="15m"):
        return self._bars, self._fetched_at


class _StubSegmentFeed(_StubBarsFeed):
    """Adds the historical-segment surface so the route's paging contract
    (headers, validators, cursor validation) is pinned at the HTTP layer."""

    def __init__(self, bars, fetched_at, seg_bars, has_more=True):
        super().__init__(bars, fetched_at)
        self._seg_bars = seg_bars
        self._has_more = has_more

    def get_historical_segment(self, symbol, timeframe="15m", before=0):
        return self._seg_bars, self._fetched_at, self._has_more


def _bars_client(fetched_at):
    """A bare app whose only route of interest is ``/api/market/bars``."""
    from fastapi import FastAPI
    from app.api.routes import create_api_router
    from app.models.trading import Bar

    bars = [
        Bar(time=1000 + i * 60, open=100.0 + i, high=101.0 + i, low=99.0 + i,
            close=100.5 + i, volume=10.0)
        for i in range(3)
    ]
    stub = FastAPI()
    stub.include_router(create_api_router(ledger, _StubBarsFeed(bars, fetched_at)))
    return TestClient(stub)


def _segment_client(seg_bars, has_more=True, fetched_at=None):
    """A bare app wired to a segment-capable feed, for paging-contract tests."""
    from fastapi import FastAPI
    from app.api.routes import create_api_router
    from app.models.trading import Bar

    bars = [
        Bar(time=1000 + i * 60, open=100.0 + i, high=101.0 + i, low=99.0 + i,
            close=100.5 + i, volume=10.0)
        for i in range(3)
    ]
    fresh_at = time.time() if fetched_at is None else fetched_at
    stub = FastAPI()
    stub.include_router(create_api_router(
        ledger, _StubSegmentFeed(bars, fresh_at, seg_bars, has_more)))
    return TestClient(stub)


def test_bars_response_carries_cache_validators():
    client = _bars_client(time.time())
    resp = client.get("/api/market/bars?symbol=SPY&timeframe=15m", headers=AUTH)

    assert resp.status_code == 200
    assert len(resp.json()) == 3
    assert resp.headers["X-Cache"] == "HIT"
    assert resp.headers["Age"] == "0"
    etag = resp.headers["ETag"]
    assert etag.startswith('W/"SPY-15m-')
    # 15m TTL is 120s, so a just-fetched response is reusable for a while.
    assert resp.headers["Cache-Control"].startswith("public, max-age=")
    assert int(resp.headers["Cache-Control"].split("=")[1]) > 0


def test_bars_conditional_request_returns_304():
    client = _bars_client(time.time())
    first = client.get("/api/market/bars?symbol=SPY&timeframe=15m", headers=AUTH)
    etag = first.headers["ETag"]

    second = client.get(
        "/api/market/bars?symbol=SPY&timeframe=15m",
        headers={**AUTH, "If-None-Match": etag},
    )
    assert second.status_code == 304
    assert second.content == b""
    assert second.headers["ETag"] == etag


def test_bars_conditional_request_accepts_weak_and_listed_validators():
    client = _bars_client(time.time())
    etag = client.get("/api/market/bars?symbol=SPY&timeframe=15m", headers=AUTH).headers["ETag"]
    opaque = etag[2:].strip('"')  # same tag without the W/ marker and quotes

    listed = client.get(
        "/api/market/bars?symbol=SPY&timeframe=15m",
        headers={**AUTH, "If-None-Match": f'"other", {opaque}'},
    )
    assert listed.status_code == 304

    wildcard = client.get(
        "/api/market/bars?symbol=SPY&timeframe=15m",
        headers={**AUTH, "If-None-Match": "*"},
    )
    assert wildcard.status_code == 304


def test_stale_bars_are_served_but_marked_stale():
    client = _bars_client(time.time() - 3600)
    resp = client.get("/api/market/bars?symbol=SPY&timeframe=1m", headers=AUTH)

    # Old data is still far more useful than an empty chart.
    assert resp.status_code == 200
    assert len(resp.json()) == 3
    assert resp.headers["X-Cache"] == "STALE"
    assert resp.headers["Cache-Control"] == "public, max-age=0"
    assert int(resp.headers["Age"]) >= 3600


def test_bars_without_a_fetch_time_are_not_cacheable():
    client = _bars_client(0.0)
    resp = client.get("/api/market/bars?symbol=SPY&timeframe=15m", headers=AUTH)

    assert resp.status_code == 200
    assert resp.headers["X-Cache"] == "MISS"
    assert resp.headers["Cache-Control"] == "no-store"
    assert "ETag" not in resp.headers


def test_hist_segment_route_contract():
    """The paging contract the frontend drives off: strictly-older bars, a
    has-more flag, a segment ETag and a shared-cache-friendly policy."""
    from app.models.trading import Bar

    cursor = 1_800_000_000
    seg = [
        Bar(time=cursor - 900 + i * 60, open=100.0, high=101.0, low=99.0,
            close=100.5, volume=10.0)
        for i in range(3)
    ]
    client = _segment_client(seg, has_more=True)
    resp = client.get(f"/api/market/bars?symbol=SPY&timeframe=15m&before={cursor}", headers=AUTH)

    assert resp.status_code == 200
    body = resp.json()
    assert all(b["time"] < cursor for b in body)
    assert resp.headers["X-Bars-Has-More"] == "1"
    assert int(resp.headers["X-Bars-Oldest"]) == seg[0].time
    assert resp.headers["ETag"].startswith(f'W/"SPY-15m-h{cursor}-')
    assert resp.headers["Cache-Control"] == (
        "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400"
    )


def test_hist_segment_conditional_request_returns_304():
    from app.models.trading import Bar

    cursor = 1_800_000_000
    seg = [
        Bar(time=cursor - 900, open=100.0, high=101.0, low=99.0, close=100.5, volume=10.0)
    ]
    client = _segment_client(seg, has_more=False)
    first = client.get(f"/api/market/bars?symbol=SPY&timeframe=15m&before={cursor}", headers=AUTH)
    etag = first.headers["ETag"]

    second = client.get(
        f"/api/market/bars?symbol=SPY&timeframe=15m&before={cursor}",
        headers={**AUTH, "If-None-Match": etag},
    )
    assert second.status_code == 304
    assert second.content == b""
    # The paging headers survive the 304: a shared cache replaying it must
    # still know the segment is a terminal edge.
    assert second.headers["X-Bars-Has-More"] == "0"
    assert second.headers["ETag"] == etag
    assert second.headers["Cache-Control"].startswith("public, max-age=")


def test_hist_segment_temporary_empty_returns_503():
    """``([], 0.0, False)`` is "couldn't get it right now" (upstream failure,
    cooldown, single-flight miss) — a 200 here would be pinned by CF for
    s-maxage=7d and brick the segment. It must 503 with no-store so the edge
    stays uncertain and retries through to the origin."""
    client = _segment_client([], has_more=False, fetched_at=0.0)
    resp = client.get(
        f"/api/market/bars?symbol=SPY&timeframe=15m&before={int(time.time())}",
        headers=AUTH,
    )

    assert resp.status_code == 503
    assert resp.headers["Cache-Control"] == "no-store"
    assert int(resp.headers["Retry-After"]) > 0
    assert "ETag" not in resp.headers


def test_hist_segment_cached_terminal_empty_stays_200():
    """A real terminal empty (young symbol, fetched_at > 0) is a fact worth
    caching — it must stay a cacheable 200, not trip the 503 path."""
    cursor = int(time.time())
    client = _segment_client([], has_more=False, fetched_at=time.time())
    resp = client.get(f"/api/market/bars?symbol=SPY&timeframe=15m&before={cursor}", headers=AUTH)

    assert resp.status_code == 200
    assert resp.json() == []
    assert resp.headers["X-Bars-Has-More"] == "0"
    assert resp.headers["Cache-Control"].startswith("public, max-age=")


def test_hist_segment_rejects_non_positive_cursor():
    client = _segment_client([], has_more=False)

    for bad in ("0", "-5"):
        resp = client.get(f"/api/market/bars?symbol=SPY&timeframe=15m&before={bad}", headers=AUTH)
        assert resp.status_code == 400, bad
        assert "before" in resp.json()["detail"]


def test_hist_segment_rejects_daily_timeframes():
    """Daily and coarser buckets are served whole; a cursor there is a
    client bug and must 400, not silently return a truncated window."""
    client = _segment_client([], has_more=False)

    for tf in ("1d", "1wk", "1mo"):
        resp = client.get(f"/api/market/bars?symbol=SPY&timeframe={tf}&before=1800000000", headers=AUTH)
        assert resp.status_code == 400, tf
        assert "served whole" in resp.json()["detail"]


def test_market_bars_crypto_1d_full_history_vs_equity_route(monkeypatch):
    """End-to-end HTTP route test pinning full CRYPTO 1d inception bars vs equity route."""
    from datetime import datetime, timezone
    from fastapi import FastAPI
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter
    from app.api.routes import create_api_router
    from app.engine.crypto_feed import CryptoFeedService
    from app.engine.multi_market_feed import MultiMarketFeed
    from app.models.trading import Bar

    t_2010 = int(datetime(2010, 7, 17, 0, 0, tzinfo=timezone.utc).timestamp())
    t_2026 = int(datetime(2026, 12, 16, 0, 0, tzinfo=timezone.utc).timestamp())
    equity_bars = [Bar(time=t_2026 - 100 * 86400, open=60.0, high=61.0, low=59.0, close=60.5, volume=100.0)]

    class _UsStub:
        symbols = ["KO"]
        latest_quotes = {}
        last_trade_prices = {}
        historical_bars = {}

        def get_bars_with_meta(self, symbol, timeframe="15m"):
            return equity_bars, 1700000000.0

    crypto_feed = CryptoFeedService(symbols=["BTC-USD"], enabled=True)
    monkeypatch.setattr(crypto_feed, "_fetch_coinbase_candles", lambda *_a, **_kw: [])
    monkeypatch.setattr(
        CryptoHistoryAdapter,
        "fetch_full_daily_history",
        classmethod(lambda cls, sym, coinbase_bars=None: [
            Bar(time=t_2010, open=0.05, high=0.06, low=0.05, close=0.05, volume=10.0),
            Bar(time=t_2026, open=90000.0, high=91000.0, low=89500.0, close=90500.0, volume=500.0),
        ]),
    )

    mm = MultiMarketFeed(_UsStub(), _UsStub(), crypto_feed=crypto_feed)
    app = FastAPI()
    app.include_router(create_api_router(ledger, mm))
    client = TestClient(app)

    r_btc = client.get("/api/market/bars?symbol=BTC-USD&timeframe=1d", headers=AUTH)
    assert r_btc.status_code == 200
    assert r_btc.json()[0]["time"] == t_2010 and len(r_btc.json()) == 2

    r_ko = client.get("/api/market/bars?symbol=KO&timeframe=1d", headers=AUTH)
    assert r_ko.status_code == 200 and r_ko.json()[0]["time"] == equity_bars[0].time

    r_bad = client.get("/api/market/bars?symbol=BTC-USD&timeframe=1d&before=1800000000", headers=AUTH)
    assert r_bad.status_code == 400


def test_market_tickers_conditional_request(monkeypatch):
    """The tickers ETag hashes the rendered body: identical rows revalidate to
    304, and a moved price earns a new validator - never a lying 304."""
    from datetime import datetime, timezone

    from fastapi import FastAPI

    from app.api.routes import create_api_router
    from app.models.trading import Quote

    class _Broker:
        def get_fx_rates(self):
            return {"USD": 1.0}

    quote = Quote(
        symbol="SPY", bid=99.9, ask=100.1, last=100.0, volume=123,
        timestamp=datetime(2026, 11, 11, 15, 0, tzinfo=timezone.utc),
    )

    class _StaticFeed:
        symbols = ["SPY"]
        historical_bars: dict = {}

        def get_latest_quote(self, symbol: str):
            return quote

        def get_daily_stats(self, symbol: str):
            return {"prev_close": 100.0, "day_high": 101.0, "day_low": 99.0, "volume": 123}

        def ensure_daily_stats(self, *args, **kwargs):
            return None

    # A fresh router owns an empty tickers cache: r1 is the cold path, r2 the
    # cached path with the live-quote overlay - exactly the production sequence.
    app2 = FastAPI()
    app2.include_router(create_api_router(_Broker(), _StaticFeed()))
    client = TestClient(app2)

    r1 = client.get("/api/market/tickers?market=US", headers=AUTH)
    assert r1.status_code == 200
    assert r1.json()[0]["price"] == 100.0
    etag = r1.headers.get("etag")
    assert etag

    r2 = client.get(
        "/api/market/tickers?market=US", headers={**AUTH, "If-None-Match": etag}
    )
    assert r2.status_code == 304

    # A moved price must invalidate: new body, new validator. The move stays
    # inside the cached day range - the range guard clips out-of-range prints
    # back to the cached price by design, and that path is covered above.
    quote.last = 100.5
    r3 = client.get(
        "/api/market/tickers?market=US", headers={**AUTH, "If-None-Match": etag}
    )
    assert r3.status_code == 200
    assert r3.json()[0]["price"] == 100.5
    assert r3.headers.get("etag") != etag


def test_market_tickers_open_session_stale_etag_consistent(monkeypatch):
    """During open market hours an undecorated stale quote must still emit the
    same ``isStale`` boolean on cold build and cached overlay so 304 holds."""
    from datetime import datetime, timezone
    from fastapi import FastAPI
    from app.api.routes import create_api_router
    from app.models.trading import Quote

    monkeypatch.setattr(
        "app.api.routes.freshness_updates",
        lambda _ts, _mkt, now=None: {"age_seconds": 3600.0, "is_stale": True},
    )

    class _Broker:
        def get_fx_rates(self):
            return {"USD": 1.0}

    old_quote = Quote(
        symbol="SPY", bid=99.9, ask=100.1, last=100.0, volume=123,
        timestamp=datetime(2026, 11, 11, 15, 0, tzinfo=timezone.utc),
        is_stale=None,
    )

    class _Feed:
        symbols = ["SPY"]
        historical_bars: dict = {}

        def get_latest_quote(self, _sym: str):
            return old_quote

        def get_daily_stats(self, _sym: str):
            return {"prev_close": 100.0, "day_high": 101.0, "day_low": 99.0, "volume": 123}

        def ensure_daily_stats(self, *args, **kwargs):
            return None

    app2 = FastAPI()
    app2.include_router(create_api_router(_Broker(), _Feed()))
    client = TestClient(app2)

    r1 = client.get("/api/market/tickers?market=US", headers=AUTH)
    assert r1.status_code == 200
    assert r1.json()[0]["isStale"] is True
    r2 = client.get(
        "/api/market/tickers?market=US",
        headers={**AUTH, "If-None-Match": r1.headers["etag"]},
    )
    assert r2.status_code == 304


def test_portfolio_history_endpoint(monkeypatch):
    """/api/portfolio/history forwards to the venue curve; a fresh account
    (no history) is a 404 the client maps to its empty state, never zeros."""
    from fastapi import FastAPI

    from app.api.routes import create_api_router

    class _Broker:
        def __init__(self, history):
            self._history = history
            self.calls = []

        def get_equity_history(self, period="1M", timeframe="1D"):
            self.calls.append((period, timeframe))
            return self._history

    curve = {
        "points": [{"time": 1791849600, "equity": 100000.0},
                   {"time": 1791936000, "equity": 100500.0}],
        "base_value": 100000.0,
    }
    broker = _Broker(curve)
    app = FastAPI(); app.include_router(create_api_router(broker, _StubBarsFeed([], 0.0)))
    client = TestClient(app)
    resp = client.get("/api/portfolio/history?period=1M", headers=AUTH)
    assert resp.status_code == 200
    body = resp.json()
    assert body["base_currency"] == "USD"
    assert body["points"] == curve["points"]
    assert broker.calls == [("1M", "1D")]

    # Fresh account: the venue has no curve yet.
    empty = _Broker(None)
    app2 = FastAPI(); app2.include_router(create_api_router(empty, _StubBarsFeed([], 0.0)))
    client2 = TestClient(app2)
    assert client2.get("/api/portfolio/history", headers=AUTH).status_code == 404
    assert client2.get("/api/portfolio/history").status_code == 401


def test_symbol_lookup_resolves_any_valid_shape():
    """/api/market/symbol-lookup must probe beyond the curated catalog.

    The watchlist search box filters a fixed catalog; a valid unlisted code
    (9984.T typed bare, 002415.SZ, BRK-B) looked like a miss. The endpoint
    resolves through resolve_symbol then asks Yahoo's meta for the truth.
    """
    from unittest.mock import patch

    from fastapi import FastAPI

    from app.api.routes import create_api_router

    app = FastAPI(); app.include_router(create_api_router(ledger, _StubBarsFeed([], 0.0)))
    client = TestClient(app)

    with patch("app.api.routes.YahooFinanceAdapter.fetch_meta") as meta:
        meta.return_value = {
            "regularMarketPrice": 7320.0,
            "chartPreviousClose": 7300.0,
            "currency": "JPY",
            "exchangeName": "JPX",
            "timezone": "Asia/Tokyo",
        }
        resp = client.get("/api/market/symbol-lookup",
                          params={"symbol": "9984", "market": "JP"}, headers=AUTH)
    assert resp.status_code == 200
    body = resp.json()
    # Bare numeric under the JP hint pads to the 4-digit Yahoo code.
    assert body["symbol"] == "9984.T"
    assert body["currency"] == "JPY"
    assert body["price"] == 7320.0

    with patch("app.api.routes.YahooFinanceAdapter.fetch_meta") as meta:
        meta.return_value = {"regularMarketPrice": 12.5, "currency": "CNY"}
        resp = client.get("/api/market/symbol-lookup",
                          params={"symbol": "002415", "market": "CN"}, headers=AUTH)
    assert resp.status_code == 200
    assert resp.json()["symbol"] == "002415.SZ"


def test_symbol_lookup_unknown_symbol_is_404():
    from unittest.mock import patch

    from fastapi import FastAPI

    from app.api.routes import create_api_router

    app = FastAPI(); app.include_router(create_api_router(ledger, _StubBarsFeed([], 0.0)))
    client = TestClient(app)
    with patch("app.api.routes.YahooFinanceAdapter.fetch_meta", return_value=None):
        resp = client.get("/api/market/symbol-lookup", params={"symbol": "ZZZZZ"}, headers=AUTH)
    assert resp.status_code == 404


def test_symbol_lookup_rejects_bad_shapes_and_requires_auth():
    from fastapi import FastAPI

    from app.api.routes import create_api_router

    app = FastAPI(); app.include_router(create_api_router(ledger, _StubBarsFeed([], 0.0)))
    client = TestClient(app)
    assert client.get("/api/market/symbol-lookup", params={"symbol": "../../etc"}).status_code == 401
    resp = client.get("/api/market/symbol-lookup", params={"symbol": "../../etc"}, headers=AUTH)
    assert resp.status_code == 400
    resp = client.get("/api/market/symbol-lookup", params={"symbol": "0700.XX"}, headers=AUTH)
    assert resp.status_code == 400


def test_order_submission_is_idempotent_under_client_order_id():
    """2026-11-16 review pin: a retry after a lost response must replay the
    original order, not place a second live one. The same client_order_id
    answers with the same order (current venue state preferred)."""
    with TestClient(app) as client:
        payload = {
            "symbol": "SPY", "side": "BUY", "order_type": "MARKET",
            "quantity": 1,
            "client_order_id": "client-uuid-123",
        }
        first = client.post("/api/orders", json=payload, headers=AUTH)
        assert first.status_code == 200
        second = client.post("/api/orders", json=payload, headers=AUTH)
        assert second.status_code == 200
        assert second.json()["order_id"] == first.json()["order_id"], \
            "retry with the same client_order_id must not create a new order"
        # The reconcile path needs the key echoed on the LIST too, not only
        # on the submit response: a client whose POST response was lost
        # matches its locally-pending order to the broker row through it.
        rows = client.get("/api/orders", headers=AUTH).json()
        echoed = [r for r in rows if r.get("client_order_id") == "client-uuid-123"]
        assert echoed and echoed[0]["order_id"] == first.json()["order_id"], \
            "GET /orders must echo client_order_id for the reconcile match"
        # Two positions of 1 share would prove a double execution; one proves
        # the replay returned the original order.
        p = client.get("/api/portfolio", headers=AUTH).json()
        assert p["positions"]["SPY"]["quantity"] == 1


def test_concurrent_submissions_with_same_client_order_id_place_one_order():
    """2026-11-20 review pin: the idempotency key must also hold for two
    submissions racing IN FLIGHT, not only for a retry after the first
    finished. Both threads used to miss the map and reach the venue twice."""
    import threading
    # The real app + simulation feed: the submit path calls
    # actual_feed.get_latest_quote before routing to the broker, so a bare
    # FastAPI() + stub feed would 500 (and the real app's feed answers SPY).
    from app.main import broker as routed_broker
    client = TestClient(app)

    # Slow the venue just enough for the two threads to overlap inside the
    # submission path (past the fast replay check, into the in-flight lock).
    from unittest.mock import patch
    real_submit = routed_broker.submit_order
    def slow_submit(*args, **kwargs):
        import time as _t
        _t.sleep(0.15)
        return real_submit(*args, **kwargs)
    with patch.object(routed_broker, "submit_order", side_effect=slow_submit):
        barrier = threading.Barrier(2)
        results: list = []
        errors: list = []
        def fire():
            barrier.wait()
            try:
                r = client.post("/api/orders", json={
                    "symbol": "SPY", "side": "BUY", "order_type": "MARKET",
                    "quantity": 1, "client_order_id": "race-uuid-1",
                }, headers=AUTH)
                results.append(r.json().get("order_id"))
            except Exception as exc:
                errors.append(repr(exc))
        t1 = threading.Thread(target=fire)
        t2 = threading.Thread(target=fire)
        t1.start(); t2.start(); t1.join(30); t2.join(30)

    assert not errors, f"submit errors: {errors}"
    assert len(results) == 2 and all(results), results
    assert results[0] == results[1], \
        f"concurrent same-key submissions must answer one order: {results}"
    # Two fills would prove a double execution; one proves the lock held.
    p = client.get("/api/portfolio", headers=AUTH).json()
    assert p["positions"]["SPY"]["quantity"] == 1


def test_auth_failures_are_rate_limited_per_ip():
    """2026-11-16 review pin: without a failure budget an attacker could
    probe the token at wire speed forever. After AUTH_FAIL_LIMIT failures
    inside the window, the IP gets 429 even with the correct token."""
    from fastapi import FastAPI
    from app.api.routes import create_api_router
    from app.core import auth as auth_mod

    app = FastAPI(); app.include_router(create_api_router(ledger, _StubBarsFeed([], 0.0)))
    client = TestClient(app)
    try:
        for _ in range(auth_mod.AUTH_FAIL_LIMIT):
            resp = client.get("/api/portfolio", headers={"X-Auth-Token": "wrong"})
            assert resp.status_code == 401
        # Window exhausted: even the correct token is now throttled.
        resp = client.get("/api/portfolio", headers=AUTH)
        assert resp.status_code == 429
        assert "Retry-After" in resp.headers
    finally:
        auth_mod._auth_failures.clear()


def test_cancel_via_router_reports_failure_as_error():
    """2026-11-16 review pin: a cancel that cannot reach the venue must
    surface as an error, never as a silent 200 (the order may still fill)."""
    from unittest.mock import patch
    from fastapi import FastAPI
    from app.api.routes import create_api_router
    from app.main import broker as routed_broker

    app = FastAPI(); app.include_router(create_api_router(routed_broker, _StubBarsFeed([], 0.0)))
    client = TestClient(app)
    with patch.object(virtual_engine, "cancel_order", side_effect=ValueError("Cancel request failed")):
        resp = client.delete("/api/orders/ord_does_not_matter", headers=AUTH)
        assert resp.status_code == 400
        assert resp.json()["detail"], "the failure reason must reach the client"


def test_session_cookie_login_use_and_revoke():
    """2026-11-16 token upgrade: the browser path exchanges the admin token
    (header) once for an HttpOnly session cookie, uses the cookie for every
    later call, and revokes it on logout."""
    with TestClient(app) as client:
        # Login: valid admin token in the header mints the session
        resp = client.post("/api/auth/login", headers=AUTH)
        assert resp.status_code == 200
        set_cookie = resp.headers.get("set-cookie", "")
        assert "st_session=" in set_cookie
        assert "httponly" in set_cookie.lower()
        assert "samesite=strict" in set_cookie.lower()

        # The cookie alone now authenticates (no X-Auth-Token header)
        cookie_value = set_cookie.split("st_session=")[1].split(";")[0]
        resp = client.get("/api/portfolio", cookies={"st_session": cookie_value})
        assert resp.status_code == 200

        # A session token in the header works too (API-client path)
        resp = client.get("/api/portfolio", headers={"X-Auth-Token": cookie_value})
        assert resp.status_code == 200

        # Logout revokes: the same cookie is dead afterwards
        resp = client.delete("/api/auth/session", cookies={"st_session": cookie_value})
        assert resp.status_code == 200
        resp = client.get("/api/portfolio", cookies={"st_session": cookie_value})
        assert resp.status_code == 401

        # The admin token itself still works (script path unchanged)
        resp = client.get("/api/portfolio", headers=AUTH)
        assert resp.status_code == 200


def test_spa_cache_headers_and_missing_asset_404(tmp_path, monkeypatch):
    """Browser routes serving SPA index.html and version.json must never be staled across deploys,
    and missing hashed assets under /assets/ must return 404 instead of HTML."""
    index_file = tmp_path / "index.html"
    index_file.write_text("<!doctype html><html><body>ok</body></html>", encoding="utf-8")
    monkeypatch.setattr(main, "static_dir", str(tmp_path))

    with TestClient(app) as client:
        # Missing version.json returns JSON 404 (never HTML fallback)
        missing_ver = client.get("/version.json")
        assert missing_ver.status_code == 404
        assert missing_ver.headers.get("content-type", "").startswith("application/json")

        # Present version.json returns JSON with strict no-cache headers
        (tmp_path / "version.json").write_text(
            '{"buildId":"abc1234-1","commit":"abc1234","builtAt":"2026-12-16T00:00:00Z"}',
            encoding="utf-8",
        )
        ver_resp = client.get("/version.json")
        assert ver_resp.status_code == 200
        assert ver_resp.json()["buildId"] == "abc1234-1"
        assert "no-cache" in ver_resp.headers.get("cache-control", "").lower()
        assert "no-store" in ver_resp.headers.get("cache-control", "").lower()

        spa_resp = client.get("/overview")
        assert spa_resp.status_code == 200
        assert "no-cache" in spa_resp.headers.get("cache-control", "").lower()
        assert "no-store" in spa_resp.headers.get("cache-control", "").lower()

        missing_asset = client.get("/assets/nonexistent-hash.js")
        assert missing_asset.status_code == 404
        assert missing_asset.headers.get("content-type", "").startswith("application/json")

        health_resp = client.get("/health")
        assert health_resp.status_code == 200
        assert "no-cache" not in health_resp.headers.get("cache-control", "").lower()
