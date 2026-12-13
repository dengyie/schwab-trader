"""
Portfolio ledger for a multi-market, multi-currency cash account.

Positions keep their prices and costs in the exchange's native currency (what a
trader sees on the ticket), while cash, realized P&L and every account total are
kept in the base currency (USD). A trade in a foreign currency is converted at
the FX rate effective when it executes, so the account never silently gains or
loses money to a rounding shortcut.

The ledger is mutated by the feed thread (mark-to-market on every quote) and by
worker threads serving HTTP requests (`GET /api/portfolio`, order submission).
Every read returns a copy taken under the ledger's lock: handing out the live
`Portfolio` let the API serialize `positions` while the feed was rewriting them.
"""
from __future__ import annotations

import math
import threading
from typing import List, Optional

from app.core.markets import local_date, market_of, within_day_range
from app.models.trading import Portfolio, Position, Trade, OrderSide, Quote


class PortfolioLedger:
    def __init__(self, initial_capital: float = 10000.0, fx=None):
        self.portfolio = Portfolio(cash=initial_capital, initial_capital=initial_capital)
        self._fx = fx
        self._lock = threading.RLock()

    # -- FX ---------------------------------------------------------------
    def _rate(self, currency: str, explicit: Optional[float] = None) -> float:
        if explicit and explicit > 0:
            return explicit
        if self._fx is not None:
            return self._fx.usd_per_unit(currency)
        return 1.0

    def refresh_fx(self) -> None:
        """Stamp the portfolio with the current USD-per-unit rates."""
        with self._lock:
            if self._fx is not None:
                self.portfolio.fx_rates = self._fx.all_rates()
            else:
                self.portfolio.fx_rates = {"USD": 1.0}

    # -- reads ------------------------------------------------------------
    def get_portfolio(self) -> Portfolio:
        """A detached copy; callers must never mutate the live account."""
        with self._lock:
            self.refresh_fx()
            return self.portfolio.model_copy(deep=True)

    def get_position(self, symbol: str) -> Optional[Position]:
        with self._lock:
            pos = self.portfolio.positions.get(symbol.upper())
            return pos.model_copy(deep=True) if pos is not None else None

    def portfolio_snapshot(self) -> Portfolio:
        """Consistent copy for persistence (no FX refresh)."""
        with self._lock:
            return self.portfolio.model_copy(deep=True)

    def fx_rates(self) -> dict:
        with self._lock:
            return dict(self.portfolio.fx_rates)

    def update_quote(self, quote: Quote) -> None:
        """Mark-to-market revaluation on fresh quote.

        A lone stale bid (thin IEX moment) can contradict the session range;
        do not let it pull the mark outside the real day high/low. Prefer a
        clean in-range print, else keep the previous mark.
        """
        symbol = quote.symbol.upper()
        if quote.last is None or not math.isfinite(quote.last) or quote.last <= 0:
            return
        with self._lock:
            pos = self.portfolio.positions.get(symbol)
            if pos is None:
                return
            if not within_day_range(quote.last, quote.day_low, quote.day_high):
                return
            pos.current_price = quote.last

    # -- writes -----------------------------------------------------------
    def replace_portfolio(self, portfolio: Portfolio) -> None:
        """Install a restored snapshot as the live account."""
        with self._lock:
            self.portfolio = portfolio

    def apply_trade(self, trade: Trade) -> bool:
        """
        Execute trade against portfolio cash and position.
        Returns True if successfully settled, False if insufficient buying power.
        """
        symbol = trade.symbol.upper()
        market = market_of(symbol)
        currency = trade.currency or market.currency
        rate = self._rate(currency, trade.fx_rate)

        trade_total = trade.price * trade.quantity
        trade_total_usd = trade_total * rate
        # Commission is booked in USD.
        total_debit_usd = trade_total_usd + trade.commission

        with self._lock:
            if trade.side == OrderSide.BUY:
                if self.portfolio.cash < total_debit_usd:
                    return False

                self.portfolio.cash = round(self.portfolio.cash - total_debit_usd, 8)
                if symbol not in self.portfolio.positions:
                    self.portfolio.positions[symbol] = Position(
                        symbol=symbol,
                        quantity=trade.quantity,
                        avg_cost=trade.price,
                        current_price=trade.price,
                        market=market.code,
                        currency=currency,
                        cost_basis_usd=round(trade_total_usd, 8),
                        bought_on=local_date(market),
                    )
                else:
                    pos = self.portfolio.positions[symbol]
                    new_qty = round(pos.quantity + trade.quantity, 8)
                    if new_qty > 0:
                        pos.avg_cost = round(
                            ((pos.quantity * pos.avg_cost) + trade_total) / new_qty, 8
                        )
                    pos.quantity = new_qty
                    pos.current_price = trade.price
                    pos.cost_basis_usd = round(pos.cost_basis_usd + trade_total_usd, 8)
                    pos.market = market.code
                    pos.currency = currency
                    pos.bought_on = local_date(market)

            elif trade.side == OrderSide.SELL:
                pos = self.portfolio.positions.get(symbol)
                if not pos or pos.quantity + 1e-9 < trade.quantity:
                    return False  # Disallow naked shorting in a paper cash account

                exec_qty = min(trade.quantity, pos.quantity)
                exec_total_usd = trade.price * exec_qty * rate
                net_proceeds_usd = round(exec_total_usd - trade.commission, 8)
                self.portfolio.cash = round(self.portfolio.cash + net_proceeds_usd, 8)

                # Realized P&L: prorate the USD cost basis of the units sold.
                portion = exec_qty / pos.quantity if pos.quantity > 1e-10 else 1.0
                cost_basis_sold = pos.cost_basis_usd * portion
                realized_usd = exec_total_usd - cost_basis_sold - trade.commission

                # Native-currency realized P&L, for display next to the position.
                native_commission = trade.commission / rate if rate else trade.commission
                native_realized = (trade.price - pos.avg_cost) * exec_qty - native_commission
                trade.realized_pnl = round(native_realized, 8)

                pos.realized_pnl = round(pos.realized_pnl + native_realized, 8)
                pos.realized_pnl_usd = round(pos.realized_pnl_usd + realized_usd, 8)
                self.portfolio.realized_pnl = round(
                    self.portfolio.realized_pnl + realized_usd, 8
                )

                pos.cost_basis_usd = round(max(0.0, pos.cost_basis_usd - cost_basis_sold), 8)
                pos.quantity = round(pos.quantity - exec_qty, 8)
                pos.current_price = trade.price

                # If fully closed (within float dust tolerance), retain record with 0 qty
                if pos.quantity <= 1e-8:
                    pos.quantity = 0.0
                    pos.avg_cost = 0.0
                    pos.cost_basis_usd = 0.0
                    pos.bought_on = None

            return True

    def reset(self, initial_capital: Optional[float] = None) -> None:
        with self._lock:
            cap = (
                initial_capital
                if initial_capital is not None
                else self.portfolio.initial_capital
            )
            self.portfolio = Portfolio(cash=cap, initial_capital=cap)

    # -- helpers ----------------------------------------------------------
    def symbols(self) -> List[str]:
        with self._lock:
            return list(self.portfolio.positions)
