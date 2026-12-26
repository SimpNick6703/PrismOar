from __future__ import annotations

from pathlib import Path

from prism_tools.db import apply_sql_file, open_sqlite

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations"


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
    assert settings["cors.allow_local_origins"] == "true"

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
        INSERT INTO messages (id, thread_id, role, content_text, created_at)
        VALUES (?, ?, ?, ?, ?)
        """,
        ("msg_1", "thr_1", "user", "Investigating ntp-drift-worker timeout errors", 1),
    )
    hits = conn.execute(
        "SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?",
        ("timeout",),
    ).fetchall()
    assert hits == [("msg_1",)]

    conn.execute("DELETE FROM messages WHERE id = ?", ("msg_1",))
    hits_after = conn.execute(
        "SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?",
        ("timeout",),
    ).fetchall()
    assert hits_after == []
