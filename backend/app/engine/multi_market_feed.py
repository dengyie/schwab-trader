"""
Routes market-data reads to the feed that owns the symbol's market.

US symbols keep the Alpaca streaming service (unchanged behaviour); every other
venue is served by the Yahoo polling feed. The wrapper exposes the same surface
the API and the websocket handler already use, so no caller needs to know which
provider answered.
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any, Callable, Dict, List, Optional, Tuple

from app.core.markets import resolve_symbol
from app.models.trading import Bar, Quote, Trade

logger = logging.getLogger(__name__)


class MultiMarketFeed:
    # A feed probe that hangs must not hang the health endpoint: the deploy
    # gate gives up long before this, and a timed-out feed is itself the
    # signal we want to report.
    HEALTH_PROBE_TIMEOUT = 1.0

    def __init__(
        self,
        us_feed,
        intl_feed,
        us_market_code: str = "US",
        crypto_feed=None,
        crypto_market_code: str = "CRYPTO",
    ):
        self._us = us_feed
        self._intl = intl_feed
        self._us_code = us_market_code
        self._crypto = crypto_feed
        self._crypto_code = crypto_market_code

    # -- routing ----------------------------------------------------------
    def _route(self, symbol: object):
        ref = resolve_symbol(symbol)
        if ref is None:
            return None, None
        if ref.market.code == self._us_code:
            return ref.symbol, self._us
        if self._crypto is not None and ref.market.code == self._crypto_code:
            return ref.symbol, self._crypto
        return ref.symbol, self._intl

    def _feed_for_market(self, market: Optional[str]):
        code = (market or self._us_code).upper()
        if code == self._us_code:
            return self._us
        if self._crypto is not None and code == self._crypto_code:
            return self._crypto
        return self._intl

    def _all_feeds(self) -> List[Any]:
        feeds = [self._us, self._intl]
        if self._crypto is not None and self._crypto not in feeds:
            feeds.append(self._crypto)
        return feeds

    # -- quotes -----------------------------------------------------------
    def decorate_quote(self, quote: Optional[Quote]) -> Optional[Quote]:
        """Broadcast-path decoration entry point (see main.on_feed_quote).

        Only the US (Alpaca) feed attaches consolidated daily context; the
        Yahoo feed has no daily-stats sweep to decorate with. Delegating here
        keeps the wrapper main.py quotes through wire-compatible with the
        bare Alpaca feed it replaced (2026-11-23 fix: broadcasts crashed with
        AttributeError when websocket clients were connected).
        """
        if hasattr(self._us, "decorate_quote"):
            return self._us.decorate_quote(quote)
        return quote

    def get_latest_quote(self, symbol: str) -> Optional[Quote]:
        canonical, feed = self._route(symbol)
        if feed is None:
            return None
        try:
            return feed.get_latest_quote(canonical)
        except Exception as exc:
            logger.warning("Quote lookup failed for %s: %s", canonical, exc)
            return None

    def get_bars(self, symbol: str, timeframe: str = "15m") -> List[Bar]:
        canonical, feed = self._route(symbol)
        if feed is None:
            return []
        try:
            if hasattr(feed, "get_bars"):
                return feed.get_bars(canonical, timeframe=timeframe)
            return feed.get_historical_bars(canonical)
        except Exception as exc:
            logger.warning("Bar lookup failed for %s (%s): %s", canonical, timeframe, exc)
            return []

    def get_bars_with_meta(self, symbol: str, timeframe: str = "15m") -> Tuple[List[Bar], float]:
        """Bars plus when they were fetched, for HTTP cache validators.

        Feeds that do not track a fetch time report 0.0, which the API turns
        into "always revalidate" instead of a bogus freshness claim.
        """
        canonical, feed = self._route(symbol)
        if feed is None:
            return [], 0.0
        try:
            if hasattr(feed, "get_bars_with_meta"):
                return feed.get_bars_with_meta(canonical, timeframe=timeframe)
            if hasattr(feed, "get_bars"):
                return feed.get_bars(canonical, timeframe=timeframe), 0.0
            return feed.get_historical_bars(canonical), 0.0
        except Exception as exc:
            logger.warning("Bar lookup failed for %s (%s): %s", canonical, timeframe, exc)
            return [], 0.0

    def get_historical_bars(self, symbol: str) -> List[Bar]:
        return self.get_bars(symbol, timeframe="1m")

    def get_historical_segment(
        self, symbol: str, timeframe: str, before: int
    ) -> Tuple[List[Bar], float, bool]:
        """One immutable history page for the owning feed.

        Every concrete feed implements paging on the same Yahoo upstream (or
        synthetically, in simulation), so a missing method here is a wiring
        bug, surfaced by raising instead of silently returning "no history".
        """
        canonical, feed = self._route(symbol)
        if feed is None:
            return [], 0.0, False
        getter = getattr(feed, "get_historical_segment", None)
        if getter is None:
            raise AttributeError(f"feed {type(feed).__name__} lacks get_historical_segment")
        try:
            return getter(canonical, timeframe=timeframe, before=before)
        except Exception as exc:
            logger.warning("History segment failed for %s (%s<%s): %s", canonical, timeframe, before, exc)
            return [], 0.0, False

    def ensure_daily_stats(
        self, market: Optional[str] = None, symbols: Optional[List[str]] = None
    ) -> None:
        """Warm the daily context for a whole market, at most one upstream call.

        ``symbols`` lets a caller warm exactly the rows it is about to serve
        (a watchlist can hold names outside the catalog); without it the market
        catalog is used.
        """
        feed = self._feed_for_market(market)
        warmer = getattr(feed, "ensure_daily_stats", None)
        if not callable(warmer):
            return
        try:
            warmer(list(symbols) if symbols else self._market_symbols(feed, market))
        except Exception as exc:
            logger.warning("Daily stats warm-up failed: %s", exc)

    def _market_symbols(self, feed, market: Optional[str]) -> Optional[List[str]]:
        if not market:
            return None
        try:
            from app.core.markets import MARKETS

            return list(MARKETS.require(market.upper()).catalog)
        except Exception:
            return None

    def get_daily_stats(self, symbol: str) -> Dict[str, float]:
        """Previous close and today's range/volume, when the provider has them."""
        canonical, feed = self._route(symbol)
        if feed is None:
            return {}
        getter = getattr(feed, "get_daily_stats", None)
        if not callable(getter):
            return {}
        try:
            return getter(canonical) or {}
        except Exception as exc:
            logger.warning("Daily stats lookup failed for %s: %s", canonical, exc)
            return {}

    def get_order_book(self, symbol: str) -> Optional[Dict[str, Any]]:
        canonical, feed = self._route(symbol)
        if feed is None:
            return None
        getter = getattr(feed, "get_order_book", None)
        if callable(getter):
            try:
                return getter(canonical)
            except Exception as exc:
                logger.warning("Order book lookup failed for %s: %s", canonical, exc)
        return None

    def get_recent_trades(self, symbol: str) -> List[Trade]:
        canonical, feed = self._route(symbol)
        if feed is None:
            return []
        getter = getattr(feed, "get_recent_trades", None)
        if callable(getter):
            try:
                return getter(canonical) or []
            except Exception as exc:
                logger.warning("Recent trades lookup failed for %s: %s", canonical, exc)
        return []

    # -- subscriptions ----------------------------------------------------
    def subscribe_quote(self, callback: Callable[[Quote], None]) -> None:
        self._us.subscribe_quote(callback)
        self._intl.subscribe_quote(callback)
        if self._crypto is not None:
            self._crypto.subscribe_quote(callback)

    def subscribe_bar(self, callback: Callable[[str, Bar], None]) -> None:
        self._us.subscribe_bar(callback)
        self._intl.subscribe_bar(callback)
        if self._crypto is not None and hasattr(self._crypto, "subscribe_bar"):
            self._crypto.subscribe_bar(callback)

    def subscribe_trade(self, callback: Callable[[Trade], None]) -> None:
        if hasattr(self._us, "subscribe_trade"):
            self._us.subscribe_trade(callback)
        if self._crypto is not None and hasattr(self._crypto, "subscribe_trade"):
            self._crypto.subscribe_trade(callback)

    def subscribe_depth(self, callback: Callable[[str, Dict[str, Any]], None]) -> None:
        if self._crypto is not None and hasattr(self._crypto, "subscribe_depth"):
            self._crypto.subscribe_depth(callback)

    # -- watch (websocket subscriptions) ----------------------------------
    def activate(self, symbol: str) -> None:
        canonical, feed = self._route(symbol)
        if feed is not None and hasattr(feed, "activate"):
            feed.activate(canonical)

    def deactivate(self, symbol: str) -> None:
        canonical, feed = self._route(symbol)
        if feed is not None and hasattr(feed, "deactivate"):
            feed.deactivate(canonical)

    # -- lifecycle --------------------------------------------------------
    async def start(self) -> None:
        await self._us.start()
        await self._intl.start()
        if self._crypto is not None:
            await self._crypto.start()

    async def stop(self) -> None:
        for feed in reversed(self._all_feeds()):
            try:
                await feed.stop()
            except Exception:
                pass

    # -- health -----------------------------------------------------------
    async def health(self) -> Dict[str, Any]:
        """Per-venue feed state, so a probe can name the degraded feed.

        A whole-app "ok" hides the two cases that matter operationally: the US
        stream being rejected while REST keeps prices moving, and the US feed
        itself failing to answer at all. The former already shows up as
        ``quota_exceeded`` / ``consecutive_failures``; here a feed that takes
        more than ``HEALTH_PROBE_TIMEOUT`` to reply, or that raises, is reported
        as degraded rather than silently dropped.
        """
        async def _probe(feed: object, method: str) -> Dict[str, Any]:
            getter = getattr(feed, method, None)
            if not callable(getter):
                return {"state": "unavailable",
                        "error": f"feed has no callable {method}()"}
            loop = asyncio.get_running_loop()
            task = loop.create_task(asyncio.to_thread(getter))
            try:
                done, _ = await asyncio.wait({task}, timeout=self.HEALTH_PROBE_TIMEOUT)
            finally:
                if not task.done():
                    task.cancel()
            if not done:
                return {"state": "unreachable", "connected": False,
                        "error": f"{method}() timed out after "
                                 f"{self.HEALTH_PROBE_TIMEOUT:.1f}s"}
            try:
                result = task.result()
            except Exception as exc:
                return {"state": "unreachable", "connected": False, "error": str(exc)}
            if not isinstance(result, dict):
                return {"state": "unreachable", "connected": False,
                        "error": f"{method}() returned {type(result).__name__}"}
            return result

        # Concurrent on purpose: the probes are independent, and serialised
        # they would add up to 2s of worst case against the route's own
        # HEALTH_BUDGET — a pair of slow probes would then wipe the whole
        # per-feed payload down to a single timeout error.
        if self._crypto is not None:
            us_state, intl_state, crypto_state = await asyncio.gather(
                _probe(self._us, "stream_health"),
                _probe(self._intl, "health"),
                _probe(self._crypto, "health"),
            )
            return {"us": us_state, "intl": intl_state, "crypto": crypto_state}
        us_state, intl_state = await asyncio.gather(
            _probe(self._us, "stream_health"),
            _probe(self._intl, "health"),
        )
        return {"us": us_state, "intl": intl_state}

    # -- attributes read by the API layer ---------------------------------
    @property
    def symbols(self) -> List[str]:
        all_syms = list(self._us.symbols) + list(self._intl.symbols)
        if self._crypto is not None:
            all_syms.extend(list(self._crypto.symbols))
        return list(dict.fromkeys(all_syms))

    @property
    def latest_quotes(self) -> Dict[str, Quote]:
        merged: Dict[str, Quote] = dict(getattr(self._intl, "latest_quotes", {}))
        if self._crypto is not None:
            merged.update(getattr(self._crypto, "latest_quotes", {}))
        merged.update(getattr(self._us, "latest_quotes", {}))
        return merged

    @property
    def last_trade_prices(self) -> Dict[str, float]:
        merged: Dict[str, float] = dict(getattr(self._intl, "last_trade_prices", {}))
        if self._crypto is not None:
            merged.update(getattr(self._crypto, "last_trade_prices", {}))
        merged.update(getattr(self._us, "last_trade_prices", {}))
        return merged

    @property
    def historical_bars(self) -> Dict[str, List[Bar]]:
        merged: Dict[str, List[Bar]] = dict(getattr(self._intl, "historical_bars", {}))
        if self._crypto is not None:
            merged.update(getattr(self._crypto, "historical_bars", {}))
        merged.update(getattr(self._us, "historical_bars", {}))
        return merged
