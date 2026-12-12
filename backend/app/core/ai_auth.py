"""
Scoped Agent API Key issuance, HMAC-SHA256 hashing, and persistence store.

Format: ``stk_agent_<8-hex-prefix>.<url-safe-secret>``
Only the one-way HMAC digest and non-sensitive prefix are persisted on disk;
the raw key is returned exactly once upon creation.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

from app.core.config import settings
from app.engine.state_store import JsonStateStore
from app.models.ai import (
    AiKeyCreateRequest,
    AiKeyPatchRequest,
    AiKeyPolicy,
    AiKeyRecord,
    AiKeySummary,
)
from app.models.trading import utc_now

KEY_PREFIX_TAG = "stk_agent_"
AI_KEYS_VERSION = 1
_LAST_USED_FLUSH_SECONDS = 60.0


def is_agent_key_token(token: Optional[str]) -> bool:
    return isinstance(token, str) and token.startswith(KEY_PREFIX_TAG)


def _pepper_bytes() -> bytes:
    pepper = settings.ai_key_pepper or settings.admin_token or "schwab-trader-default-pepper"
    return pepper.encode("utf-8")


def hash_agent_key(raw_key: str) -> str:
    return hmac.new(_pepper_bytes(), raw_key.encode("utf-8"), hashlib.sha256).hexdigest()


def parse_agent_key_prefix(raw_key: str) -> Optional[str]:
    if not is_agent_key_token(raw_key):
        return None
    if "." not in raw_key:
        return None
    prefix, secret = raw_key.split(".", 1)
    if len(prefix) != len(KEY_PREFIX_TAG) + 8 or len(secret) < 16:
        return None
    return prefix


class AiKeyStore:
    """Thread-safe store of Scoped Agent API keys backed by JsonStateStore."""

    def __init__(self, state_dir: Optional[str] = None, filename: str = "ai_keys.json"):
        self._store = JsonStateStore(state_dir, filename) if state_dir else None
        self._lock = threading.RLock()
        self._keys: Dict[str, AiKeyRecord] = {}
        self._by_prefix: Dict[str, str] = {}
        self._last_flush_at = 0.0
        self._dirty_usage = False
        self._load()

    def _load(self) -> None:
        if self._store is None:
            return
        snap = self._store.load()
        raw_items = (snap or {}).get("keys") or []
        with self._lock:
            self._keys.clear()
            self._by_prefix.clear()
            for item in raw_items:
                try:
                    rec = AiKeyRecord(**item)
                    self._keys[rec.key_id] = rec
                    self._by_prefix[rec.key_prefix] = rec.key_id
                except Exception:
                    continue

    def _save_locked(self) -> bool:
        if self._store is None:
            self._dirty_usage = False
            self._last_flush_at = time.time()
            return True
        ok = self._store.save(
            {
                "version": AI_KEYS_VERSION,
                "saved_at": utc_now().isoformat(),
                "keys": [rec.model_dump(mode="json") for rec in self._keys.values()],
            }
        )
        if ok:
            self._dirty_usage = False
            self._last_flush_at = time.time()
        return bool(ok)

    def create_key(self, req: AiKeyCreateRequest) -> Tuple[AiKeyRecord, str]:
        with self._lock:
            while True:
                short_hex = secrets.token_hex(4)
                key_prefix = f"{KEY_PREFIX_TAG}{short_hex}"
                if key_prefix not in self._by_prefix:
                    break
            secret_part = secrets.token_urlsafe(32)
            raw_key = f"{key_prefix}.{secret_part}"
            now = utc_now()
            expires_at = (
                now + timedelta(days=req.expires_in_days)
                if req.expires_in_days is not None
                else None
            )
            rec = AiKeyRecord(
                key_id=str(uuid.uuid4()),
                key_prefix=key_prefix,
                key_hash=hash_agent_key(raw_key),
                name=req.name.strip(),
                description=req.description.strip(),
                scopes=list(req.scopes),
                policy=req.policy.model_copy(deep=True),
                status="active",
                created_at=now,
                updated_at=now,
                expires_at=expires_at,
            )
            self._keys[rec.key_id] = rec
            self._by_prefix[rec.key_prefix] = rec.key_id
            if not self._save_locked():
                self._keys.pop(rec.key_id, None)
                self._by_prefix.pop(rec.key_prefix, None)
                raise RuntimeError("Failed to persist newly created Agent API key")
            return rec.model_copy(deep=True), raw_key

    def list_keys(self) -> List[AiKeyRecord]:
        with self._lock:
            rows = [rec.model_copy(deep=True) for rec in self._keys.values()]
        rows.sort(key=lambda r: r.created_at, reverse=True)
        return rows

    def get_key(self, key_id: str) -> Optional[AiKeyRecord]:
        with self._lock:
            rec = self._keys.get(key_id)
            return rec.model_copy(deep=True) if rec else None

    def patch_key(self, key_id: str, req: AiKeyPatchRequest) -> Optional[AiKeyRecord]:
        with self._lock:
            rec = self._keys.get(key_id)
            if rec is None:
                return None
            if rec.status == "revoked":
                raise ValueError("Revoked API key cannot be modified")
            snapshot = rec.model_copy(deep=True)
            if req.name is not None:
                rec.name = req.name.strip()
            if req.description is not None:
                rec.description = req.description.strip()
            if req.scopes is not None:
                if not req.scopes:
                    raise ValueError("At least one scope is required")
                rec.scopes = list(dict.fromkeys(req.scopes))
            if req.policy is not None:
                rec.policy = req.policy.model_copy(deep=True)
            if req.status is not None:
                rec.status = req.status
            rec.updated_at = utc_now()
            if not self._save_locked():
                self._keys[key_id] = snapshot
                raise RuntimeError("Failed to persist Agent API key changes")
            return rec.model_copy(deep=True)

    def revoke_key(self, key_id: str) -> Optional[AiKeyRecord]:
        with self._lock:
            rec = self._keys.get(key_id)
            if rec is None:
                return None
            snapshot = rec.model_copy(deep=True)
            rec.status = "revoked"
            rec.updated_at = utc_now()
            if not self._save_locked():
                self._keys[key_id] = snapshot
                raise RuntimeError("Failed to persist Agent API key revocation")
            return rec.model_copy(deep=True)

    def verify_key(
        self, raw_key: Optional[str], client_ip: Optional[str] = None
    ) -> Tuple[Optional[AiKeyRecord], Optional[str]]:
        """Verify an incoming agent key.

        Returns ``(record, error_reason)``:
        - Invalid format or digest mismatch -> ``(None, None)`` (treated as 401 brute-force miss)
        - Valid digest but paused / revoked / expired -> ``(None, "<reason>")`` (treated as 403)
        - Valid & active -> ``(record_copy, None)``
        """
        if not raw_key:
            return None, None
        prefix = parse_agent_key_prefix(raw_key)
        if prefix is None:
            return None, None
        digest = hash_agent_key(raw_key)
        now_dt = utc_now()
        with self._lock:
            key_id = self._by_prefix.get(prefix)
            if not key_id:
                return None, None
            rec = self._keys.get(key_id)
            if rec is None:
                return None, None
            if not hmac.compare_digest(rec.key_hash, digest):
                return None, None

            # Signature is authentic; lifecycle checks return 403 rather than 401.
            if rec.status == "revoked":
                return None, "Agent API key has been revoked"
            if rec.status == "paused":
                return None, "Agent API key is paused"
            if rec.expires_at is not None:
                exp = rec.expires_at
                if exp.tzinfo is None:
                    exp = exp.replace(tzinfo=timezone.utc)
                if exp <= now_dt:
                    return None, "Agent API key has expired"

            rec.last_used_at = now_dt
            if client_ip:
                rec.last_used_ip = client_ip
            self._dirty_usage = True
            if time.time() - self._last_flush_at >= _LAST_USED_FLUSH_SECONDS:
                self._save_locked()
            return rec.model_copy(deep=True), None

    def flush(self) -> None:
        with self._lock:
            if self._dirty_usage:
                self._save_locked()
