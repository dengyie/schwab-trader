"""Tests for Scoped Agent API Key issuance, HMAC hashing, auth dependencies, and audit store."""
from __future__ import annotations

from datetime import timedelta

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from app.core import auth
from app.core.ai_auth import AiKeyStore
from app.core.config import settings
from app.engine.ai_audit import AiAuditStore
from app.models.ai import (
    AiKeyCreateRequest,
    AiKeyPatchRequest,
    AiProposal,
    AuthPrincipal,
)
from app.models.trading import utc_now


def test_ai_key_store_create_verify_and_revoke(tmp_path):
    old_token = settings.admin_token
    settings.admin_token = "test-admin-secret"
    try:
        store = AiKeyStore(str(tmp_path))
        rec, raw_key = store.create_key(
            AiKeyCreateRequest(
                name="momentum-bot",
                description="Test key",
                scopes=["market:read", "trade:propose"],
            )
        )
        assert raw_key.startswith(f"{rec.key_prefix}.")
        # Raw secret is never persisted on disk
        persisted = (tmp_path / "ai_keys.json").read_text(encoding="utf-8")
        assert raw_key not in persisted
        assert rec.key_hash in persisted

        # Reload from disk and verify round-trip
        reloaded = AiKeyStore(str(tmp_path))
        verified, reason = reloaded.verify_key(raw_key, client_ip="1.2.3.4")
        assert reason is None
        assert verified is not None
        assert verified.key_id == rec.key_id
        assert verified.last_used_ip == "1.2.3.4"

        # Wrong secret with same prefix returns (None, None) -> 401
        bad_key = f"{rec.key_prefix}.definitelywrongsecret123456"
        verified_bad, reason_bad = reloaded.verify_key(bad_key)
        assert verified_bad is None
        assert reason_bad is None

        # Pause -> 403 reason
        reloaded.patch_key(rec.key_id, AiKeyPatchRequest(status="paused"))
        verified_paused, reason_paused = reloaded.verify_key(raw_key)
        assert verified_paused is None
        assert reason_paused == "Agent API key is paused"

        # Reactivate & expire -> 403 reason
        reloaded.patch_key(rec.key_id, AiKeyPatchRequest(status="active"))
        with reloaded._lock:
            reloaded._keys[rec.key_id].expires_at = utc_now() - timedelta(minutes=1)
        verified_exp, reason_exp = reloaded.verify_key(raw_key)
        assert verified_exp is None
        assert reason_exp == "Agent API key has expired"

        # Revoke -> immutable 403
        reloaded.revoke_key(rec.key_id)
        verified_rev, reason_rev = reloaded.verify_key(raw_key)
        assert verified_rev is None
        assert reason_rev == "Agent API key has been revoked"
    finally:
        settings.admin_token = old_token


def test_auth_dependencies_enforce_owner_and_scopes(tmp_path):
    old_token = settings.admin_token
    prev_store = auth._ai_key_store
    settings.admin_token = "owner-secret-token"
    auth.clear_auth_failures_for_test()
    store = AiKeyStore(str(tmp_path))
    auth.init_ai_key_store(store)

    app = FastAPI()

    @app.get("/market")
    def read_market(p: AuthPrincipal = Depends(auth.require_scope("market:read"))):
        return {"role": p.role, "key_id": p.key_id}

    @app.post("/execute")
    def exec_trade(p: AuthPrincipal = Depends(auth.require_scope("trade:execute"))):
        return {"role": p.role}

    @app.post("/owner-only")
    def owner_only(p: AuthPrincipal = Depends(auth.require_owner)):
        return {"role": p.role}

    try:
        _, raw_key = store.create_key(
            AiKeyCreateRequest(
                name="reader-proposer",
                scopes=["market:read", "trade:propose"],
            )
        )
        client = TestClient(app)

        # Agent with X-AI-Key passes market:read, blocked on trade:execute & owner-only
        r = client.get("/market", headers={"X-AI-Key": raw_key})
        assert r.status_code == 200
        assert r.json()["role"] == "agent"

        r_bearer = client.get("/market", headers={"Authorization": f"Bearer {raw_key}"})
        assert r_bearer.status_code == 200

        r_exec = client.post("/execute", headers={"X-AI-Key": raw_key})
        assert r_exec.status_code == 403

        r_owner = client.post("/owner-only", headers={"X-AI-Key": raw_key})
        assert r_owner.status_code == 403

        # Owner passes everything
        r_admin = client.post("/owner-only", headers={"X-Auth-Token": "owner-secret-token"})
        assert r_admin.status_code == 200
        assert r_admin.json()["role"] == "owner"

        # Invalid agent key guesses trigger 401 and throttle subsequent agent attempts with 429
        # without letting an agent DoS owner credentials on the same IP.
        for _ in range(auth.AUTH_FAIL_LIMIT):
            miss = client.get(
                "/market",
                headers={"X-AI-Key": "stk_agent_12345678.wrongsecret999999999", "CF-Connecting-IP": "9.9.9.9"},
            )
            assert miss.status_code == 401
        throttled_agent = client.get(
            "/market",
            headers={"X-AI-Key": raw_key, "CF-Connecting-IP": "9.9.9.9"},
        )
        assert throttled_agent.status_code == 429
        owner_ok = client.get(
            "/market",
            headers={"X-Auth-Token": "owner-secret-token", "CF-Connecting-IP": "9.9.9.9"},
        )
        assert owner_ok.status_code == 200
    finally:
        auth.init_ai_key_store(prev_store)
        auth.clear_auth_failures_for_test()
        settings.admin_token = old_token


def test_ai_audit_store_proposals_usage_and_attribution(tmp_path):
    audit = AiAuditStore(str(tmp_path))
    try:
        audit.log_event(
            actor_role="agent",
            action="order.submit",
            outcome="allowed",
            ai_key_id="k1",
            key_prefix="stk_agent_a1b2c3d4",
            symbol="BTC-USD",
            market="CRYPTO",
            notional_usd=450.0,
            reason_text="Momentum breakout",
            related_id="ord-1",
        )
        events = audit.query_audit(key_id="k1", symbol="btc-usd")
        assert len(events) == 1
        assert events[0].notional_usd == 450.0

        audit.increment_daily_usage("k1", orders_delta=1, volume_usd_delta=450.0)
        cnt, vol, rej = audit.get_daily_usage("k1")
        assert (cnt, vol, rej) == (1, 450.0, 0)
        assert audit.get_total_daily_volume_usd() == 450.0

        now = utc_now()
        prop = AiProposal(
            proposal_id="prop-1",
            ai_key_id="k1",
            key_name="bot-1",
            action_type="order",
            symbol="NVDA",
            market="US",
            currency="USD",
            payload={"symbol": "NVDA", "side": "BUY", "order_type": "MARKET", "quantity": 2},
            ref_price=140.0,
            estimated_usd=280.0,
            ai_reason="Earnings catalyst",
            created_at=now,
            expires_at=now + timedelta(minutes=5),
        )
        audit.create_proposal(prop)
        pending = audit.list_proposals(status="PENDING")
        assert len(pending) == 1
        resolved = audit.resolve_proposal(
            "prop-1", status="EXECUTED", resolved_by="owner", result_order_id="ord-us-1"
        )
        assert resolved is not None and resolved.status == "EXECUTED"

        audit.record_order_attribution(
            order_id="ord-1",
            client_order_id="cli-1",
            source="ai",
            ai_key_id="k1",
            ai_key_name="bot-1",
            proposal_id="prop-1",
            ai_reason="Breakout",
            symbol="BTC-USD",
            market="CRYPTO",
            side="BUY",
            notional_usd=450.0,
        )
        audit.add_realized_pnl_usd("ord-1", 42.5)
        summary = audit.attribution_summary()
        assert summary.ai_total.orders_count == 1
        assert summary.ai_total.realized_pnl_usd == 42.5
    finally:
        audit.close()


def test_agent_log_redaction_filter_and_store_rollback(tmp_path, monkeypatch):
    import logging
    from app.main import _RedactAgentKeyFilter

    flt = _RedactAgentKeyFilter()
    secret = "stk_agent_deadbeef.SuperSecretValue123"
    record = logging.LogRecord(
        name="app.sub.child",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg=f"auth={secret} token=%s",
        args=(secret,),
        exc_info=None,
    )
    record.exc_text = f"RuntimeError: leaked {secret}"
    assert flt.filter(record) is True
    assert secret not in record.msg
    assert "stk_agent_[REDACTED]" in record.msg
    assert secret not in str(record.args)
    assert secret not in (record.exc_text or "")

    dict_rec = logging.LogRecord(
        name="app.sub",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="key=%(k)s",
        args=None,
        exc_info=None,
    )
    dict_rec.args = {"k": secret}
    assert flt.filter(dict_rec) is True
    assert dict_rec.args["k"] == "stk_agent_[REDACTED]"

    # Persistence rollback test on AiKeyStore
    old_token = settings.admin_token
    settings.admin_token = "test-rollback-secret"
    try:
        store = AiKeyStore(str(tmp_path))
        rec, _ = store.create_key(AiKeyCreateRequest(name="ok", scopes=["market:read"]))
        monkeypatch.setattr(store, "_save_locked", lambda: False)
        import pytest

        with pytest.raises(RuntimeError):
            store.create_key(AiKeyCreateRequest(name="fail-create", scopes=["market:read"]))
        assert len(store.list_keys()) == 1

        with pytest.raises(RuntimeError):
            store.patch_key(rec.key_id, AiKeyPatchRequest(status="paused"))
        assert store.get_key(rec.key_id).status == "active"

        with pytest.raises(RuntimeError):
            store.revoke_key(rec.key_id)
        assert store.get_key(rec.key_id).status == "active"
    finally:
        settings.admin_token = old_token
