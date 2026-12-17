import os

# Set test environment defaults before any app modules are imported
os.environ["BROKER_PROVIDER"] = "virtual"
os.environ["MARKET_DATA_PROVIDER"] = "simulation"
# No network calls while testing: fallback FX rates are deterministic and the
# international (Yahoo) feed stays dark.
os.environ["FX_ENABLED"] = "0"
os.environ["INTL_MARKET_DATA"] = "0"
# No on-disk book: tests must never inherit positions or orders from a previous
# run (persistence itself is covered explicitly in test_multi_market.py).
os.environ["STATE_DIR"] = "off"


import pytest


@pytest.fixture(autouse=True)
def _reset_defeatbeta_state():
    """The defeatbeta adapter caches per-symbol frames and failure cooldowns
    at module level; a test that exercises the real fetch (not a wholesale
    monkeypatch) must not leak that state into its neighbours."""
    import app.adapters.defeatbeta_adapter as db
    from app.adapters.crypto_history_adapter import CryptoHistoryAdapter

    def _clear_caches():
        with db._cache_lock:
            db._frame_cache.clear()
            db._cooldown.clear()
            db._last_error = ""
        with CryptoHistoryAdapter._lock:
            CryptoHistoryAdapter._bitfinex_backoff_until = 0.0
            CryptoHistoryAdapter._coincodex_backoff_until = 0.0
            CryptoHistoryAdapter._bitstamp_backoff_until = 0.0
            CryptoHistoryAdapter._bitfinex_pair_cache.clear()
            CryptoHistoryAdapter._bitfinex_pair_checked_at.clear()
            CryptoHistoryAdapter._bitstamp_unsupported_at.clear()
            CryptoHistoryAdapter._archive_errors.update({"count": 0.0, "consecutive": 0.0, "last_ts": 0.0})

    _clear_caches()
    yield
    _clear_caches()
