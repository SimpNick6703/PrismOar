from __future__ import annotations

from datetime import UTC, datetime

from prism_tools.credits import evaluate_credit_policy, percent_used


def test_credit_policy_fail_closed_and_percent_used() -> None:
    now = datetime(2026, 12, 26, 10, 0, tzinfo=UTC)

    assert evaluate_credit_policy(100.0, "", now) is False
    assert evaluate_credit_policy(0.0, "2026-12-31T23:59:00+05:30", now) is False
    assert evaluate_credit_policy(100.0, "2025-01-01T00:00:00Z", now) is False
    assert evaluate_credit_policy(100.0, "2026-12-31T23:59:00+05:30", now) is True

    assert percent_used(25.0, 100.0) == 25.0
    assert percent_used(150.0, 100.0) == 100.0
    assert percent_used(10.0, 0.0) == 100.0
