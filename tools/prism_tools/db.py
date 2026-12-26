"""Local SQLite helper aligned with Cloudflare D1 migrations."""

from __future__ import annotations

import sqlite3
from pathlib import Path


def open_sqlite(db_path: str | Path) -> sqlite3.Connection:
    """Open a SQLite connection with foreign keys and WAL mode enabled.

    Example:
        >>> conn = open_sqlite(":memory:")
    """
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA foreign_keys = ON;")
    if str(db_path) != ":memory:":
        conn.execute("PRAGMA journal_mode = WAL;")
    return conn


def apply_sql_file(conn: sqlite3.Connection, sql_path: Path) -> None:
    """Execute a SQL migration file against the given SQLite connection.

    Example:
        >>> apply_sql_file(conn, Path("migrations/0001_init.sql"))
    """
    script = sql_path.read_text(encoding="utf-8")
    conn.executescript(script)
    conn.commit()
