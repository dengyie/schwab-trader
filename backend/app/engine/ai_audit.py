"""
SQLite (WAL) store for AI Control Plane audit logs, HITL proposals, daily usage,
and order/fill attribution.

When ``state_dir`` is None (e.g. CI / ``STATE_DIR=off``), falls back cleanly to
an in-memory SQLite database protected by a re-entrant lock.
"""
from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from app.models.ai import (
    AiAttributionBucket,
    AiAttributionSummary,
    AiAuditEvent,
    AiProposal,
    ProposalStatus,
)
from app.models.trading import utc_now

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS ai_audit_events (
    id              TEXT PRIMARY KEY,
    created_at      TEXT NOT NULL,
    actor_role      TEXT NOT NULL,
    ai_key_id       TEXT,
    key_prefix      TEXT,
    action          TEXT NOT NULL,
    symbol          TEXT,
    market          TEXT,
    notional_usd    REAL,
    outcome         TEXT NOT NULL,
    block_code      TEXT,
    reason_text     TEXT,
    related_id      TEXT,
    client_ip       TEXT,
    latency_ms      INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON ai_audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_key ON ai_audit_events(ai_key_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_proposals (
    proposal_id     TEXT PRIMARY KEY,
    ai_key_id       TEXT NOT NULL,
    key_name        TEXT NOT NULL,
    action_type     TEXT NOT NULL,
    symbol          TEXT NOT NULL,
    market          TEXT NOT NULL,
    currency        TEXT NOT NULL,
    payload_json    TEXT NOT NULL,
    ref_price       REAL NOT NULL,
    quote_ref_price REAL,
    estimated_usd   REAL NOT NULL,
    ai_reason       TEXT NOT NULL,
    confidence      REAL,
    status          TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    resolved_at     TEXT,
    resolved_by     TEXT,
    resolution_note TEXT,
    result_order_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON ai_proposals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_daily_usage (
    date_utc        TEXT NOT NULL,
    ai_key_id       TEXT NOT NULL,
    orders_count    INTEGER NOT NULL DEFAULT 0,
    volume_usd      REAL NOT NULL DEFAULT 0.0,
    reject_count    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (date_utc, ai_key_id)
);

CREATE TABLE IF NOT EXISTS ai_order_attributions (
    order_id         TEXT PRIMARY KEY,
    client_order_id  TEXT,
    source           TEXT NOT NULL,
    ai_key_id        TEXT,
    ai_key_name      TEXT,
    proposal_id      TEXT,
    ai_reason        TEXT,
    symbol           TEXT NOT NULL,
    market           TEXT NOT NULL,
    side             TEXT NOT NULL,
    notional_usd     REAL NOT NULL DEFAULT 0.0,
    realized_pnl_usd REAL NOT NULL DEFAULT 0.0,
    created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attr_key ON ai_order_attributions(ai_key_id, created_at DESC);
"""


def _parse_iso(val: Optional[str]) -> Optional[datetime]:
    if not val:
        return None
    dt = datetime.fromisoformat(val)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


class AiAuditStore:
    """Thread-safe SQLite store for AI audit logs, proposals, usage & attribution."""

    def __init__(self, state_dir: Optional[str] = None, filename: str = "ai_control.db"):
        self._lock = threading.RLock()
        self._is_file_backed = bool(state_dir)
        if state_dir:
            os.makedirs(state_dir, exist_ok=True)
            db_path = os.path.join(state_dir, filename)
            self._conn = sqlite3.connect(db_path, check_same_thread=False)
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            try:
                os.chmod(db_path, 0o600)
            except OSError:
                pass
        else:
            self._conn = sqlite3.connect(":memory:", check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.executescript(_SCHEMA_SQL)
            try:
                self._conn.execute("ALTER TABLE ai_proposals ADD COLUMN quote_ref_price REAL")
            except sqlite3.OperationalError:
                pass
            self._conn.commit()

    @contextlib.contextmanager
    def _write_tx(self):
        with self._lock:
            try:
                yield
                self._conn.commit()
            except Exception:
                try:
                    self._conn.rollback()
                except sqlite3.Error:
                    pass
                raise

    def checkpoint(self) -> None:
        """Flush WAL frames cleanly without invalidating singleton connections."""
        with self._lock:
            try:
                self._conn.commit()
                if self._is_file_backed:
                    self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                pass

    def close(self) -> None:
        with self._lock:
            self.checkpoint()
            self._conn.close()

    # -- Audit events ------------------------------------------------------
    def log_event(
        self,
        *,
        actor_role: str,
        action: str,
        outcome: str,
        ai_key_id: Optional[str] = None,
        key_prefix: Optional[str] = None,
        symbol: Optional[str] = None,
        market: Optional[str] = None,
        notional_usd: Optional[float] = None,
        block_code: Optional[str] = None,
        reason_text: Optional[str] = None,
        related_id: Optional[str] = None,
        client_ip: Optional[str] = None,
        latency_ms: int = 0,
    ) -> AiAuditEvent:
        now = utc_now()
        event_id = str(uuid.uuid4())
        with self._write_tx():
            self._conn.execute(
                """
                INSERT INTO ai_audit_events (
                    id, created_at, actor_role, ai_key_id, key_prefix, action,
                    symbol, market, notional_usd, outcome, block_code, reason_text,
                    related_id, client_ip, latency_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event_id,
                    now.isoformat(),
                    actor_role,
                    ai_key_id,
                    key_prefix,
                    action,
                    symbol,
                    market,
                    notional_usd,
                    outcome,
                    block_code,
                    (reason_text or "")[:500] or None,
                    related_id,
                    client_ip,
                    int(latency_ms),
                ),
            )
        return AiAuditEvent(
            id=event_id,
            created_at=now,
            actor_role=actor_role,
            ai_key_id=ai_key_id,
            key_prefix=key_prefix,
            action=action,
            symbol=symbol,
            market=market,
            notional_usd=notional_usd,
            outcome=outcome,  # type: ignore[arg-type]
            block_code=block_code,
            reason_text=reason_text,
            related_id=related_id,
            client_ip=client_ip,
            latency_ms=latency_ms,
        )

    def query_audit(
        self,
        *,
        key_id: Optional[str] = None,
        outcome: Optional[str] = None,
        symbol: Optional[str] = None,
        limit: int = 100,
        offset: int = 0,
    ) -> List[AiAuditEvent]:
        clauses: List[str] = []
        params: List[Any] = []
        if key_id:
            clauses.append("ai_key_id = ?")
            params.append(key_id)
        if outcome:
            clauses.append("outcome = ?")
            params.append(outcome)
        if symbol:
            clauses.append("UPPER(symbol) = UPPER(?)")
            params.append(symbol)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"""
            SELECT * FROM ai_audit_events
            {where}
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
        """
        params.extend([max(1, min(limit, 500)), max(0, offset)])
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        out: List[AiAuditEvent] = []
        for r in rows:
            out.append(
                AiAuditEvent(
                    id=r["id"],
                    created_at=_parse_iso(r["created_at"]) or utc_now(),
                    actor_role=r["actor_role"],
                    ai_key_id=r["ai_key_id"],
                    key_prefix=r["key_prefix"],
                    action=r["action"],
                    symbol=r["symbol"],
                    market=r["market"],
                    notional_usd=r["notional_usd"],
                    outcome=r["outcome"],
                    block_code=r["block_code"],
                    reason_text=r["reason_text"],
                    related_id=r["related_id"],
                    client_ip=r["client_ip"],
                    latency_ms=int(r["latency_ms"] or 0),
                )
            )
        return out

    # -- Daily usage & rate metrics ---------------------------------------
    def get_daily_usage(self, ai_key_id: str, date_utc: Optional[str] = None) -> Tuple[int, float, int]:
        day = date_utc or utc_now().strftime("%Y-%m-%d")
        with self._lock:
            row = self._conn.execute(
                "SELECT orders_count, volume_usd, reject_count FROM ai_daily_usage WHERE date_utc = ? AND ai_key_id = ?",
                (day, ai_key_id),
            ).fetchone()
        if row is None:
            return 0, 0.0, 0
        return int(row["orders_count"]), float(row["volume_usd"]), int(row["reject_count"])

    def get_total_daily_volume_usd(self, date_utc: Optional[str] = None) -> float:
        day = date_utc or utc_now().strftime("%Y-%m-%d")
        with self._lock:
            row = self._conn.execute(
                "SELECT COALESCE(SUM(volume_usd), 0.0) AS total FROM ai_daily_usage WHERE date_utc = ?",
                (day,),
            ).fetchone()
        return round(float(row["total"] if row else 0.0), 2)

    def increment_daily_usage(
        self,
        ai_key_id: str,
        *,
        orders_delta: int = 0,
        volume_usd_delta: float = 0.0,
        reject_delta: int = 0,
        date_utc: Optional[str] = None,
    ) -> None:
        day = date_utc or utc_now().strftime("%Y-%m-%d")
        with self._write_tx():
            self._conn.execute(
                """
                INSERT INTO ai_daily_usage (date_utc, ai_key_id, orders_count, volume_usd, reject_count)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(date_utc, ai_key_id) DO UPDATE SET
                    orders_count = orders_count + excluded.orders_count,
                    volume_usd   = volume_usd + excluded.volume_usd,
                    reject_count = reject_count + excluded.reject_count
                """,
                (day, ai_key_id, int(orders_delta), float(volume_usd_delta), int(reject_delta)),
            )

    def count_recent_key_writes(self, ai_key_id: str, window_seconds: int = 3600) -> int:
        since_dt = datetime.fromtimestamp(utc_now().timestamp() - window_seconds, tz=timezone.utc)
        with self._lock:
            row = self._conn.execute(
                """
                SELECT COUNT(*) AS cnt FROM ai_audit_events
                WHERE ai_key_id = ?
                  AND outcome IN ('allowed', 'queued_hitl')
                  AND action IN ('order.submit', 'order.propose', 'trigger.create', 'trigger.propose')
                  AND created_at >= ?
                """,
                (ai_key_id, since_dt.isoformat()),
            ).fetchone()
        return int(row["cnt"] if row else 0)

    def last_symbol_write_age_seconds(self, ai_key_id: str, symbol: str) -> Optional[float]:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT created_at FROM ai_audit_events
                WHERE ai_key_id = ?
                  AND UPPER(symbol) = UPPER(?)
                  AND outcome IN ('allowed', 'queued_hitl')
                  AND action IN ('order.submit', 'order.propose', 'trigger.create', 'trigger.propose')
                ORDER BY created_at DESC LIMIT 1
                """,
                (ai_key_id, symbol),
            ).fetchone()
        if row is None:
            return None
        dt = _parse_iso(row["created_at"])
        if dt is None:
            return None
        return max(0.0, (utc_now() - dt).total_seconds())

    # -- HITL Proposals ----------------------------------------------------
    def _row_to_proposal(self, r: sqlite3.Row) -> AiProposal:
        q_ref = r["quote_ref_price"] if "quote_ref_price" in r.keys() else None
        return AiProposal(
            proposal_id=r["proposal_id"],
            ai_key_id=r["ai_key_id"],
            key_name=r["key_name"],
            action_type=r["action_type"],
            symbol=r["symbol"],
            market=r["market"],
            currency=r["currency"],
            payload=json.loads(r["payload_json"]),
            ref_price=float(r["ref_price"]),
            quote_ref_price=float(q_ref) if q_ref is not None else None,
            estimated_usd=float(r["estimated_usd"]),
            ai_reason=r["ai_reason"],
            confidence=r["confidence"],
            status=r["status"],
            created_at=_parse_iso(r["created_at"]) or utc_now(),
            expires_at=_parse_iso(r["expires_at"]) or utc_now(),
            resolved_at=_parse_iso(r["resolved_at"]),
            resolved_by=r["resolved_by"],
            resolution_note=r["resolution_note"],
            result_order_id=r["result_order_id"],
        )

    def create_proposal(self, prop: AiProposal) -> AiProposal:
        with self._write_tx():
            self._conn.execute(
                """
                INSERT INTO ai_proposals (
                    proposal_id, ai_key_id, key_name, action_type, symbol, market, currency,
                    payload_json, ref_price, quote_ref_price, estimated_usd, ai_reason, confidence,
                    status, created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    prop.proposal_id,
                    prop.ai_key_id,
                    prop.key_name,
                    prop.action_type,
                    prop.symbol,
                    prop.market,
                    prop.currency,
                    json.dumps(prop.payload, separators=(",", ":")),
                    prop.ref_price,
                    prop.quote_ref_price,
                    prop.estimated_usd,
                    prop.ai_reason,
                    prop.confidence,
                    prop.status,
                    prop.created_at.isoformat(),
                    prop.expires_at.isoformat(),
                ),
            )
        return prop

    def find_pending_proposal_by_client_id(
        self, ai_key_id: str, client_order_id: str
    ) -> Optional[AiProposal]:
        self.expire_stale_proposals()
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM ai_proposals WHERE ai_key_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 50",
                (ai_key_id,),
            ).fetchall()
        for r in rows:
            try:
                payload = json.loads(r["payload_json"])
            except Exception:
                continue
            if payload.get("client_order_id") == client_order_id:
                return self._row_to_proposal(r)
        return None

    def get_proposal(self, proposal_id: str) -> Optional[AiProposal]:
        self.expire_stale_proposals()
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM ai_proposals WHERE proposal_id = ?", (proposal_id,)
            ).fetchone()
        return self._row_to_proposal(row) if row else None

    def list_proposals(
        self, status: Optional[str] = None, limit: int = 50
    ) -> List[AiProposal]:
        self.expire_stale_proposals()
        with self._lock:
            if status:
                rows = self._conn.execute(
                    "SELECT * FROM ai_proposals WHERE status = ? ORDER BY created_at DESC LIMIT ?",
                    (status.upper(), max(1, min(limit, 200))),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM ai_proposals ORDER BY created_at DESC LIMIT ?",
                    (max(1, min(limit, 200)),),
                ).fetchall()
        return [self._row_to_proposal(r) for r in rows]

    def expire_stale_proposals(self) -> List[str]:
        now = utc_now()
        now_iso = now.isoformat()
        with self._write_tx():
            rows = self._conn.execute(
                "SELECT proposal_id FROM ai_proposals WHERE status = 'PENDING' AND expires_at <= ?",
                (now_iso,),
            ).fetchall()
            ids = [str(r["proposal_id"]) for r in rows]
            if ids:
                self._conn.execute(
                    """
                    UPDATE ai_proposals
                    SET status = 'EXPIRED', resolved_at = ?, resolution_note = 'Expired after TTL'
                    WHERE status = 'PENDING' AND expires_at <= ?
                    """,
                    (now_iso, now_iso),
                )
        return ids

    def claim_proposal_for_execution(self, proposal_id: str) -> bool:
        """Atomically transition PENDING -> EXECUTING so concurrent approve requests never double-execute."""
        self.expire_stale_proposals()
        with self._write_tx():
            cur = self._conn.execute(
                "UPDATE ai_proposals SET status = 'EXECUTING' WHERE proposal_id = ? AND status = 'PENDING'",
                (proposal_id,),
            )
            return cur.rowcount == 1

    def release_proposal_claim(self, proposal_id: str) -> None:
        """Restore EXECUTING -> PENDING if pre-submit validation/broker submission fails before execution."""
        with self._write_tx():
            self._conn.execute(
                "UPDATE ai_proposals SET status = 'PENDING' WHERE proposal_id = ? AND status = 'EXECUTING'",
                (proposal_id,),
            )

    def resolve_proposal(
        self,
        proposal_id: str,
        *,
        status: ProposalStatus,
        resolved_by: str,
        resolution_note: Optional[str] = None,
        result_order_id: Optional[str] = None,
        require_pending: bool = False,
    ) -> Optional[AiProposal]:
        now = utc_now()
        where_status = "status = 'PENDING'" if require_pending else "status IN ('PENDING', 'EXECUTING')"
        with self._write_tx():
            cur = self._conn.execute(
                f"""
                UPDATE ai_proposals
                SET status = ?, resolved_at = ?, resolved_by = ?,
                    resolution_note = ?, result_order_id = ?
                WHERE proposal_id = ? AND {where_status}
                """,
                (
                    status,
                    now.isoformat(),
                    resolved_by,
                    resolution_note,
                    result_order_id,
                    proposal_id,
                ),
            )
            if cur.rowcount == 0:
                return None
            row = self._conn.execute(
                "SELECT * FROM ai_proposals WHERE proposal_id = ?", (proposal_id,)
            ).fetchone()
        return self._row_to_proposal(row) if row else None

    def reject_all_pending(self, reason: str = "Kill switch activated") -> List[str]:
        now = utc_now().isoformat()
        with self._write_tx():
            rows = self._conn.execute(
                "SELECT proposal_id FROM ai_proposals WHERE status IN ('PENDING', 'EXECUTING')"
            ).fetchall()
            ids = [str(r["proposal_id"]) for r in rows]
            if ids:
                self._conn.execute(
                    """
                    UPDATE ai_proposals
                    SET status = 'REJECTED', resolved_at = ?, resolved_by = 'system', resolution_note = ?
                    WHERE status IN ('PENDING', 'EXECUTING')
                    """,
                    (now, reason),
                )
        return ids

    # -- Order & Trade Attribution ----------------------------------------
    def record_order_attribution(
        self,
        *,
        order_id: str,
        client_order_id: Optional[str],
        source: str,
        ai_key_id: Optional[str],
        ai_key_name: Optional[str],
        proposal_id: Optional[str],
        ai_reason: Optional[str],
        symbol: str,
        market: str,
        side: str,
        notional_usd: float,
    ) -> None:
        now = utc_now().isoformat()
        with self._write_tx():
            self._conn.execute(
                """
                INSERT INTO ai_order_attributions (
                    order_id, client_order_id, source, ai_key_id, ai_key_name,
                    proposal_id, ai_reason, symbol, market, side, notional_usd, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(order_id) DO UPDATE SET
                    client_order_id = COALESCE(excluded.client_order_id, ai_order_attributions.client_order_id),
                    source          = excluded.source,
                    ai_key_id       = excluded.ai_key_id,
                    ai_key_name     = excluded.ai_key_name,
                    proposal_id     = excluded.proposal_id,
                    ai_reason       = excluded.ai_reason,
                    notional_usd = CASE
                        WHEN ai_order_attributions.notional_usd <= 0 AND excluded.notional_usd > 0
                        THEN excluded.notional_usd
                        ELSE ai_order_attributions.notional_usd
                    END
                """,
                (
                    order_id,
                    client_order_id,
                    source,
                    ai_key_id,
                    ai_key_name,
                    proposal_id,
                    ai_reason,
                    symbol,
                    market,
                    side,
                    float(notional_usd),
                    now,
                ),
            )

    def find_order_attribution_by_client_id(
        self, client_order_id: str, ai_key_id: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            if ai_key_id is not None:
                row = self._conn.execute(
                    "SELECT * FROM ai_order_attributions WHERE client_order_id = ? AND ai_key_id = ? LIMIT 1",
                    (client_order_id, ai_key_id),
                ).fetchone()
            else:
                row = self._conn.execute(
                    "SELECT * FROM ai_order_attributions WHERE client_order_id = ? AND source = 'human' LIMIT 1",
                    (client_order_id,),
                ).fetchone()
        return dict(row) if row else None

    def get_order_attribution(self, order_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM ai_order_attributions WHERE order_id = ?", (order_id,)
            ).fetchone()
        return dict(row) if row else None

    def all_order_attributions(self) -> Dict[str, Dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM ai_order_attributions").fetchall()
        return {str(r["order_id"]): dict(r) for r in rows}

    def get_order_attributions_for(self, order_ids: List[str]) -> Dict[str, Dict[str, Any]]:
        """Batch-fetch attribution rows for a bounded set of order IDs."""
        ids = [oid for oid in dict.fromkeys(order_ids) if oid]
        if not ids:
            return {}
        out: Dict[str, Dict[str, Any]] = {}
        with self._lock:
            for start in range(0, len(ids), 400):
                chunk = ids[start : start + 400]
                placeholders = ",".join("?" for _ in chunk)
                rows = self._conn.execute(
                    f"SELECT * FROM ai_order_attributions WHERE order_id IN ({placeholders})",
                    tuple(chunk),
                ).fetchall()
                for r in rows:
                    out[str(r["order_id"])] = dict(r)
        return out

    def add_realized_pnl_usd(self, order_id: str, realized_delta_usd: float) -> None:
        if not realized_delta_usd:
            return
        with self._write_tx():
            self._conn.execute(
                """
                UPDATE ai_order_attributions
                SET realized_pnl_usd = realized_pnl_usd + ?
                WHERE order_id = ?
                """,
                (float(realized_delta_usd), order_id),
            )

    def clear_attributions(self) -> None:
        with self._write_tx():
            self._conn.execute("DELETE FROM ai_order_attributions")

    def attribution_summary(self) -> AiAttributionSummary:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT
                    source,
                    ai_key_id,
                    COALESCE(MAX(ai_key_name), ai_key_id, 'AI Agent') AS key_label,
                    COUNT(*) AS orders_count,
                    COALESCE(SUM(notional_usd), 0.0) AS volume_usd,
                    COALESCE(SUM(realized_pnl_usd), 0.0) AS realized_pnl_usd
                FROM ai_order_attributions
                GROUP BY source, ai_key_id
                """
            ).fetchall()

        human = AiAttributionBucket(label="Human")
        ai_orders = 0
        ai_vol = 0.0
        ai_pnl = 0.0
        by_key: List[AiAttributionBucket] = []

        for r in rows:
            cnt = int(r["orders_count"])
            vol = round(float(r["volume_usd"]), 2)
            pnl = round(float(r["realized_pnl_usd"]), 2)
            if r["source"] == "human":
                human.orders_count += cnt
                human.volume_usd = round(human.volume_usd + vol, 2)
                human.realized_pnl_usd = round(human.realized_pnl_usd + pnl, 2)
            else:
                ai_orders += cnt
                ai_vol = round(ai_vol + vol, 2)
                ai_pnl = round(ai_pnl + pnl, 2)
                by_key.append(
                    AiAttributionBucket(
                        label=str(r["key_label"]),
                        key_id=r["ai_key_id"],
                        orders_count=cnt,
                        volume_usd=vol,
                        realized_pnl_usd=pnl,
                    )
                )

        by_key.sort(key=lambda b: b.volume_usd, reverse=True)
        return AiAttributionSummary(
            human=human,
            ai_total=AiAttributionBucket(
                label="AI Total",
                orders_count=ai_orders,
                volume_usd=ai_vol,
                realized_pnl_usd=ai_pnl,
            ),
            by_key=by_key,
        )
