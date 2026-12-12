"""
Single-user access control for the trading API.

The terminal is deployed on a public host, so every account-mutating or
account-reading endpoint must be authenticated. Three credentials are
accepted, in order of preference:

* an ``X-Auth-Token`` header carrying the ADMIN_TOKEN (scripts, prod_audit);
* an HttpOnly session cookie issued by ``POST /api/auth/login`` (the
  browser's normal path — the admin token never has to live in
  localStorage);
* a session token presented in the header (an API client that logged in
  once and kept the issued token).

The legacy WebSocket ``?token=`` query parameter is still honored.
"""
from __future__ import annotations

import collections
import hmac
import secrets
import threading
import time
from datetime import datetime, timezone
from typing import Callable, Deque, Dict, Optional, Tuple

from fastapi import Depends, Header, HTTPException, Request

from app.core.ai_auth import AiKeyStore, is_agent_key_token
from app.core.config import settings
from app.models.ai import AuthPrincipal

# Token-guess throttling. The comparison is constant-time, but without a
# failure budget an attacker can still probe the token at wire speed forever.
# Sliding window per client IP: after AUTH_FAIL_LIMIT failures inside
# AUTH_FAIL_WINDOW seconds, that IP gets 429 until the window drains. The
# legitimate user gets 8 wrong tokens per minute — far above any realistic
# mistype rate — while brute force collapses to 8 probes/minute.
AUTH_FAIL_WINDOW = 60.0
AUTH_FAIL_LIMIT = 8
AUTH_PENALTY_IPS = 1024  # bound the ip table against address spoofing

_auth_failures: Dict[str, Deque[float]] = {}
_auth_failures_lock = threading.Lock()

# ---------------------------------------------------------------------------
# Server-side sessions (2026-11-16): an HttpOnly cookie lets the browser
# authenticate without storing the admin token in localStorage. Sessions are
# persisted so a deploy does not force a re-login.
# ---------------------------------------------------------------------------
SESSION_COOKIE = "st_session"
SESSION_TTL_SECONDS = 7 * 24 * 3600.0
SESSIONS_VERSION = 1

_sessions: Dict[str, float] = {}
_sessions_lock = threading.Lock()
_session_store = None  # JsonStateStore, wired from main (None = memory-only)
_ai_key_store: Optional[AiKeyStore] = None


def init_session_store(store) -> None:
    """Attach the persisted session store and load any live sessions."""
    global _session_store
    _session_store = store
    if store is None:
        return
    snapshot = store.load()
    raw = (snapshot or {}).get("sessions") or {}
    now = time.time()
    with _sessions_lock:
        _sessions.clear()
        for token, expiry in raw.items():
            try:
                if float(expiry) > now:
                    _sessions[str(token)] = float(expiry)
            except (TypeError, ValueError):
                continue


def init_ai_key_store(store: Optional[AiKeyStore]) -> None:
    """Attach the Scoped Agent API Key store wired by main/tests."""
    global _ai_key_store
    _ai_key_store = store


def get_ai_key_store() -> Optional[AiKeyStore]:
    return _ai_key_store


def _persist_sessions_locked() -> None:
    if _session_store is None:
        return
    _session_store.save({
        "version": SESSIONS_VERSION,
        "saved_at": datetime.now(timezone.utc).isoformat(),
        "sessions": dict(_sessions),
    })


def create_session() -> Tuple[str, datetime]:
    """Issue a session token; returns (token, expiry)."""
    token = secrets.token_urlsafe(32)
    expiry = time.time() + SESSION_TTL_SECONDS
    with _sessions_lock:
        now = time.time()
        for t in [t for t, exp in _sessions.items() if exp <= now]:
            _sessions.pop(t, None)
        _sessions[token] = expiry
        _persist_sessions_locked()
    return token, datetime.fromtimestamp(expiry, tz=timezone.utc)


def revoke_session(token: Optional[str]) -> bool:
    if not token:
        return False
    with _sessions_lock:
        existed = _sessions.pop(token, None) is not None
        if existed:
            _persist_sessions_locked()
    return existed


def session_valid(token: Optional[str]) -> bool:
    if not token:
        return False
    with _sessions_lock:
        expiry = _sessions.get(token)
    return bool(expiry and expiry > time.time())


def client_ip_from_headers(headers: Any, fallback_host: Optional[str] = None) -> str:
    # The service binds 127.0.0.1 behind Cloudflare, so the connecting socket
    # is the tunnel, not the visitor; CF's injected header is the real source
    # and only exists for traffic CF actually proxied.
    if headers is not None:
        cf_ip = headers.get("CF-Connecting-IP") or headers.get("cf-connecting-ip")
        if cf_ip:
            return str(cf_ip)
    return fallback_host or "unknown"


def _client_ip(request: Request) -> str:
    return client_ip_from_headers(request.headers, request.client.host if request.client else None)


def _failure_key(ip: str, bucket: str = "owner") -> tuple[str, str]:
    return (bucket, ip)


def _failures_in_window(ip: str, now: float, bucket: str = "owner") -> int:
    dq = _auth_failures.get(_failure_key(ip, bucket))
    if not dq:
        return 0
    while dq and now - dq[0] > AUTH_FAIL_WINDOW:
        dq.popleft()
    return len(dq)


def is_rate_limited(ip: str, bucket: str = "owner") -> bool:
    now = time.time()
    with _auth_failures_lock:
        return _failures_in_window(ip, now, bucket) >= AUTH_FAIL_LIMIT


def _record_auth_failure(ip: str, bucket: str = "owner") -> None:
    key = _failure_key(ip, bucket)
    with _auth_failures_lock:
        dq = _auth_failures.setdefault(key, collections.deque())
        dq.append(time.time())
        if len(_auth_failures) > AUTH_PENALTY_IPS:
            oldest = min(_auth_failures, key=lambda k: _auth_failures[k][-1] if _auth_failures[k] else 0.0)
            _auth_failures.pop(oldest, None)


def _clear_auth_failures(ip: str, bucket: str = "owner") -> None:
    with _auth_failures_lock:
        dq = _auth_failures.get(_failure_key(ip, bucket))
        if dq:
            dq.clear()


def clear_auth_failures_for_test() -> None:
    with _auth_failures_lock:
        _auth_failures.clear()


def token_matches(provided: str | None) -> bool:
    """Constant-time comparison against the configured admin token."""
    expected = settings.admin_token
    if not expected or not provided:
        return False
    return hmac.compare_digest(provided, expected)


def _extract_bearer(authorization: Optional[str]) -> Optional[str]:
    if not authorization:
        return None
    parts = authorization.strip().split(" ", 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return None


def _resolve_principal(
    request: Request,
    x_auth_token: Optional[str],
    x_ai_key: Optional[str],
    authorization: Optional[str],
) -> Tuple[Optional[AuthPrincipal], Optional[str]]:
    """Return ``(AuthPrincipal, lifecycle_forbidden_reason)``."""
    ip = _client_ip(request)
    bearer = _extract_bearer(authorization)

    agent_candidate: Optional[str] = None
    if is_agent_key_token(x_ai_key):
        agent_candidate = x_ai_key
    elif is_agent_key_token(x_auth_token):
        agent_candidate = x_auth_token
    elif is_agent_key_token(bearer):
        agent_candidate = bearer

    if agent_candidate is not None and _ai_key_store is not None:
        rec, reason = _ai_key_store.verify_key(agent_candidate, client_ip=ip)
        if rec is not None:
            return (
                AuthPrincipal(
                    role="agent",
                    auth_via="agent_key",
                    key_id=rec.key_id,
                    key_name=rec.name,
                    scopes=set(rec.scopes),
                ),
                None,
            )
        if reason is not None:
            return None, reason
        return None, None

    if x_ai_key and not is_agent_key_token(x_ai_key):
        return None, None

    header_token = x_auth_token or bearer
    if token_matches(header_token):
        return (
            AuthPrincipal(role="owner", auth_via="admin_token", scopes={"*"}),
            None,
        )
    if session_valid(request.cookies.get(SESSION_COOKIE)):
        return (
            AuthPrincipal(role="owner", auth_via="session_cookie", scopes={"*"}),
            None,
        )
    if session_valid(header_token):
        return (
            AuthPrincipal(role="owner", auth_via="session_header", scopes={"*"}),
            None,
        )
    return None, None


def _credential_ok(request: Request, x_auth_token: str | None) -> bool:
    """Admin token (header), session cookie, or session token (header)."""
    principal, _ = _resolve_principal(request, x_auth_token, None, None)
    return principal is not None


def require_auth(
    request: Request,
    x_auth_token: str | None = Header(default=None),
    x_ai_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> AuthPrincipal:
    """FastAPI dependency guarding every account-facing route."""
    ip = _client_ip(request)
    bearer = _extract_bearer(authorization)
    is_agent_attempt = bool(
        x_ai_key
        or is_agent_key_token(x_auth_token)
        or is_agent_key_token(bearer)
    )
    bucket = "agent" if is_agent_attempt else "owner"
    if is_rate_limited(ip, bucket):
        raise HTTPException(
            status_code=429,
            detail="Too many failed auth attempts; retry later",
            headers={"Retry-After": str(int(AUTH_FAIL_WINDOW))},
        )

    if not settings.admin_token:
        # Fail closed: never expose trading endpoints when no token is configured.
        raise HTTPException(status_code=503, detail="ADMIN_TOKEN is not configured on the server")

    principal, forbidden_reason = _resolve_principal(
        request, x_auth_token, x_ai_key, authorization
    )
    if principal is not None:
        _clear_auth_failures(ip, "agent" if principal.role == "agent" else "owner")
        return principal

    if forbidden_reason is not None:
        raise HTTPException(status_code=403, detail=forbidden_reason)

    _record_auth_failure(ip, bucket)
    raise HTTPException(
        status_code=401,
        detail="Unauthorized",
        headers={"WWW-Authenticate": "Token"},
    )


def require_owner(principal: AuthPrincipal = Depends(require_auth)) -> AuthPrincipal:
    """Block all Agent API Keys on owner-only endpoints (reset, AI control plane)."""
    if principal.role != "owner":
        raise HTTPException(
            status_code=403,
            detail="Owner credentials required; agent keys cannot perform this action",
        )
    return principal


def require_scope(scope: str) -> Callable[[AuthPrincipal], AuthPrincipal]:
    """Build a FastAPI dependency enforcing a required agent scope."""

    def _checker(principal: AuthPrincipal = Depends(require_auth)) -> AuthPrincipal:
        if not principal.has_scope(scope):
            raise HTTPException(
                status_code=403,
                detail=f"Missing required scope: {scope}",
            )
        return principal

    return _checker
