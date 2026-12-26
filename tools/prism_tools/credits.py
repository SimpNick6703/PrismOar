"""Daily INR hosted credit policy helpers mirroring src/worker/credits.ts."""

from __future__ import annotations

import math
from datetime import UTC, datetime


def evaluate_credit_policy(daily_limit_inr: float, expires_at_iso: str, now: datetime) -> bool:
    """Return True only when limit is positive and expiry timestamp is in the future.

    Example:
        >>> evaluate_credit_policy(100.0, "2026-12-31T23:59:00+05:30", now)
        True
    """
    if not math.isfinite(daily_limit_inr) or daily_limit_inr <= 0.0:
        return False
    if not expires_at_iso.strip():
        return False
    try:
        expires = datetime.fromisoformat(expires_at_iso)
    except ValueError:
        return False
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=UTC)
    now_utc = now if now.tzinfo is not None else now.replace(tzinfo=UTC)
    return now_utc < expires


def percent_used(total_used_inr: float, daily_limit_inr: float) -> float:
    """Return bounded percentage [0, 100] of daily hosted credits consumed.

    Example:
        >>> percent_used(25.0, 100.0)
        25.0
    """
    if not math.isfinite(daily_limit_inr) or daily_limit_inr <= 0.0:
        return 100.0
    if not math.isfinite(total_used_inr) or total_used_inr <= 0.0:
        return 0.0
    return min(100.0, (total_used_inr / daily_limit_inr) * 100.0)
