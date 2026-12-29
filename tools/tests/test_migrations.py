from __future__ import annotations

import sqlite3
from pathlib import Path

from prism_tools.db import apply_sql_file, open_sqlite

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations"


def _migration_files() -> list[Path]:
    files = sorted(MIGRATIONS_DIR.glob("*.sql"))
    assert files, f"No SQL migration files found in {MIGRATIONS_DIR}"
    return files


def _apply_all_migrations(conn: sqlite3.Connection) -> None:
    for sql_path in _migration_files():
        apply_sql_file(conn, sql_path)


def _explain_details(conn: sqlite3.Connection, sql: str, params: tuple[object, ...] = ()) -> str:
    rows = conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
    return "\n".join(str(row[3]) for row in rows)


def test_migrations_apply_and_fts_triggers_sync() -> None:
    conn = open_sqlite(":memory:")
    apply_sql_file(conn, MIGRATIONS_DIR / "0001_init.sql")
    apply_sql_file(conn, MIGRATIONS_DIR / "0002_seed_config.sql")
    # Verify idempotent re-run of seed migration.
    apply_sql_file(conn, MIGRATIONS_DIR / "0002_seed_config.sql")

    settings = dict(conn.execute("SELECT key, value_json FROM app_settings").fetchall())
    assert settings["credits.daily_limit_inr"] == "100"
    assert settings["postgres_sync.mode"] == '"disabled"'
    assert settings["audit.user_log_enabled"] == "true"

    # Insert pre-existing data before migration 0003 to verify rebuild backfills existing rows.
    conn.execute(
        "INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ("usr_1", "Tester", 1, 1),
    )
    conn.execute(
        """
        INSERT INTO threads (
          id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        ("thr_1", "usr_1", "Outage Lab", "auto", "diagnose", 1, 999, 1),
    )
    conn.execute(
        """
        INSERT INTO threads (
          id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        ("thr_2", "usr_1", "Other Thread", "auto", "diagnose", 1, 999, 1),
    )
    conn.execute(
        """
        INSERT INTO messages (id, thread_id, role, content_text, created_at)
        VALUES (?, ?, ?, ?, ?)
        """,
        ("msg_pre", "thr_1", "user", "Preexisting timeout before migration", 1),
    )

    apply_sql_file(conn, MIGRATIONS_DIR / "0003_fts5_external_content_and_indexes.sql")
    # Verify idempotent re-run of migration 0003.
    apply_sql_file(conn, MIGRATIONS_DIR / "0003_fts5_external_content_and_indexes.sql")

    # Pre-existing message must be searchable after rebuild.
    pre_hits = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? AND m.thread_id = ?
        ORDER BY bm25(messages_fts, 1.0, 0.0)
        """,
        ('thread_id:"thr_1" AND content_text:("timeout")', "thr_1"),
    ).fetchall()
    assert pre_hits == [("msg_pre",)]

    # Insert new messages across two threads and verify thread-scoped MATCH isolation.
    conn.execute(
        """
        INSERT INTO messages (id, thread_id, role, content_text, created_at)
        VALUES (?, ?, ?, ?, ?)
        """,
        ("msg_1", "thr_1", "user", "Investigating ntp-drift-worker timeout errors", 2),
    )
    conn.execute(
        """
        INSERT INTO messages (id, thread_id, role, content_text, created_at)
        VALUES (?, ?, ?, ?, ?)
        """,
        ("msg_2", "thr_2", "user", "Unrelated thread timeout message", 2),
    )
    hits_thr1 = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? AND m.thread_id = ?
        ORDER BY m.id ASC
        """,
        ('thread_id:"thr_1" AND content_text:("timeout")', "thr_1"),
    ).fetchall()
    assert hits_thr1 == [("msg_1",), ("msg_pre",)]

    # Updating content_text must re-index in FTS5.
    conn.execute(
        "UPDATE messages SET content_text = ? WHERE id = ?",
        ("Resolved ntp-drift-worker latency issue", "msg_1"),
    )
    hits_after_update = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? AND m.thread_id = ?
        """,
        ('thread_id:"thr_1" AND content_text:("latency")', "thr_1"),
    ).fetchall()
    assert hits_after_update == [("msg_1",)]

    # Updating compaction_id must not corrupt FTS5.
    conn.execute(
        """
        INSERT INTO compactions (
          id, thread_id, summary_markdown, covered_message_count,
          source_token_estimate, model_used, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        ("cmp_1", "thr_1", "Summary", 1, 50, "test-model", 3),
    )
    conn.execute("UPDATE messages SET compaction_id = ? WHERE id = ?", ("cmp_1", "msg_1"))

    # Single-row delete removes only that message.
    conn.execute("DELETE FROM messages WHERE id = ?", ("msg_1",))
    hits_after_single_delete = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? AND m.thread_id = ?
        """,
        ('thread_id:"thr_1" AND content_text:("latency")', "thr_1"),
    ).fetchall()
    assert hits_after_single_delete == []

    # Cascading thread delete removes remaining thr_1 messages without affecting thr_2.
    conn.execute("DELETE FROM threads WHERE id = ?", ("thr_1",))
    hits_thr1_after_cascade = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? AND m.thread_id = ?
        """,
        ('thread_id:"thr_1" AND content_text:("timeout")', "thr_1"),
    ).fetchall()
    assert hits_thr1_after_cascade == []

    hits_thr2 = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? AND m.thread_id = ?
        """,
        ('thread_id:"thr_2" AND content_text:("timeout")', "thr_2"),
    ).fetchall()
    assert hits_thr2 == [("msg_2",)]

    # Cascading user delete clears remaining messages.
    conn.execute("DELETE FROM users WHERE id = ?", ("usr_1",))
    hits_after_user_delete = conn.execute(
        """
        SELECT m.id
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ?
        """,
        ('"timeout"',),
    ).fetchall()
    assert hits_after_user_delete == []

    # FTS5 integrity-check must pass cleanly after mixed inserts, updates, and cascade deletes.
    conn.execute("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')")


def test_secondary_indexes_used_by_query_planner() -> None:
    conn = open_sqlite(":memory:")
    _apply_all_migrations(conn)

    # Verify all targeted cascade, expiry, lookup, and maintenance queries use SEARCH index plans.
    index_checks: list[tuple[str, tuple[object, ...], str]] = [
        (
            "SELECT state_hash FROM oauth_states WHERE expires_at <= ? LIMIT ?",
            (1000, 500),
            "idx_oauth_states_expiry",
        ),
        (
            "SELECT state_hash FROM oauth_states WHERE link_user_id = ?",
            ("usr_1",),
            "idx_oauth_states_link_user",
        ),
        (
            "SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT ?",
            (1000, 500),
            "idx_sessions_expiry",
        ),
        (
            "SELECT id FROM compactions WHERE thread_id = ?",
            ("thr_1",),
            "idx_compactions_thread",
        ),
        (
            "SELECT id FROM messages WHERE compaction_id = ?",
            ("cmp_1",),
            "idx_messages_compaction",
        ),
        (
            (
                "SELECT repo_name FROM exported_repos "
                "WHERE status IN ('pending_push', 'active') AND expires_at <= ? "
                "ORDER BY expires_at ASC LIMIT ?"
            ),
            (1000, 20),
            "idx_exported_repos_status_expiry",
        ),
        (
            "SELECT repo_name FROM exported_repos WHERE thread_id = ?",
            ("thr_1",),
            "idx_exported_repos_thread",
        ),
        (
            "SELECT id FROM telemetry_events WHERE user_id = ?",
            ("usr_1",),
            "idx_telemetry_events_user",
        ),
        (
            "SELECT id FROM telemetry_events WHERE thread_id = ?",
            ("thr_1",),
            "idx_telemetry_events_thread",
        ),
        (
            "SELECT id FROM telemetry_events WHERE request_id = ?",
            ("req_1",),
            "idx_telemetry_events_request",
        ),
        (
            (
                "SELECT id FROM audit_logs "
                "WHERE scope = 'user' AND actor_user_id = ? "
                "ORDER BY created_at DESC LIMIT ?"
            ),
            ("usr_1", 50),
            "idx_audit_scope_actor_created",
        ),
        (
            (
                "SELECT request_id FROM request_logs "
                "WHERE created_at < ? AND synced_seq IS NOT NULL AND synced_seq <= ? LIMIT ?"
            ),
            (1000, 10, 500),
            "idx_req_logs_synced_created",
        ),
        (
            (
                "SELECT id FROM telemetry_events "
                "WHERE created_at < ? AND synced_seq IS NOT NULL AND synced_seq <= ? LIMIT ?"
            ),
            (1000, 10, 500),
            "idx_telemetry_events_synced_created",
        ),
        (
            (
                "SELECT id FROM audit_logs "
                "WHERE created_at < ? AND synced_seq IS NOT NULL AND synced_seq <= ? LIMIT ?"
            ),
            (1000, 10, 500),
            "idx_audit_logs_synced_created",
        ),
        (
            (
                "SELECT id FROM threads "
                "WHERE expires_at <= ? AND synced_seq IS NOT NULL AND synced_seq <= ? "
                "ORDER BY expires_at ASC LIMIT ?"
            ),
            (1000, 10, 100),
            "idx_threads_synced_expiry",
        ),
        (
            "SELECT provider, job_id FROM doc_intel_jobs WHERE expires_at <= ? LIMIT ?",
            (1000, 500),
            "idx_doc_intel_jobs_expiry",
        ),
        (
            (
                "SELECT id FROM messages "
                "WHERE thread_id = ? AND compaction_id IS NULL "
                "ORDER BY created_at ASC, id ASC LIMIT ?"
            ),
            ("thr_1", 50),
            "idx_messages_thread_uncompacted",
        ),
    ]

    no_temp_btree_indexes = {
        "idx_audit_scope_actor_created",
        "idx_req_logs_synced_created",
        "idx_telemetry_events_synced_created",
        "idx_audit_logs_synced_created",
        "idx_threads_synced_expiry",
        "idx_messages_thread_uncompacted",
    }

    for sql, params, expected_index in index_checks:
        plan = _explain_details(conn, sql, params)
        assert expected_index in plan, f"Expected {expected_index} in plan for {sql}, got:\n{plan}"
        assert "SCAN " not in plan, f"Unexpected full table SCAN for {sql}:\n{plan}"
        if expected_index in no_temp_btree_indexes:
            assert "USE TEMP B-TREE" not in plan, f"Unexpected TEMP B-TREE for {sql}:\n{plan}"


def test_all_migrations_discovered_and_idempotent() -> None:
    files = _migration_files()
    names = [p.name for p in files]
    assert "0001_init.sql" in names
    assert "0002_seed_config.sql" in names
    assert "0003_fts5_external_content_and_indexes.sql" in names
    assert "0004_doc_intel_jobs.sql" in names
    assert "0005_messages_uncompacted_partial_index.sql" in names
    assert "0006_audit_and_synced_flush_indexes.sql" in names
    assert "0007_user_otlp_destinations.sql" in names
    assert "0008_user_otlp_preferences.sql" in names

    conn = open_sqlite(":memory:")
    _apply_all_migrations(conn)
    # Re-applying all sorted migrations must remain idempotent.
    _apply_all_migrations(conn)

    tables = {
        str(row[0])
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }
    assert "doc_intel_jobs" in tables
    assert "otlp_destination_owners" in tables
    assert "user_otlp_preferences" in tables

    indexes = {
        str(row[0])
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'").fetchall()
    }
    assert "idx_doc_intel_jobs_expiry" in indexes
    assert "idx_otlp_destination_owners_user" in indexes
    assert "idx_messages_thread_uncompacted" in indexes
    assert "idx_audit_scope_actor_created" in indexes
    assert "idx_req_logs_synced_created" in indexes
    assert "idx_telemetry_events_synced_created" in indexes
    assert "idx_audit_logs_synced_created" in indexes
    assert "idx_threads_synced_expiry" in indexes
    assert "idx_audit_actor_created" not in indexes
