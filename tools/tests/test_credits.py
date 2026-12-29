from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import NotRequired, TypedDict

from prism_tools.credits import (
    InMemoryCreditLedger,
    evaluate_credit_policy,
    percent_used,
    round_inr4,
)
from prism_tools.protocols import CreditLedger, CreditPolicy

FIXTURE_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "schema-cases.json"


class CreditPolicyCaseFixture(TypedDict):
    name: str
    dailyLimitInr: float
    expiresAtIso: str
    nowIso: str
    allowed: bool
    responseCode: NotRequired[str]


class CreditRoundingCaseFixture(TypedDict):
    name: str
    input: float
    expected: float


def _load_credit_cases() -> list[CreditPolicyCaseFixture]:
    parsed: object = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    assert isinstance(parsed, dict)
    raw_cases = parsed["creditPolicyCases"]
    assert isinstance(raw_cases, list)
    cases: list[CreditPolicyCaseFixture] = []
    for item in raw_cases:
        assert isinstance(item, dict)
        name = item["name"]
        limit = item["dailyLimitInr"]
        expires = item["expiresAtIso"]
        now_iso = item["nowIso"]
        allowed = item["allowed"]
        assert isinstance(name, str)
        assert isinstance(limit, (int, float)) and not isinstance(limit, bool)
        assert isinstance(expires, str)
        assert isinstance(now_iso, str)
        assert isinstance(allowed, bool)
        case: CreditPolicyCaseFixture = {
            "name": name,
            "dailyLimitInr": float(limit),
            "expiresAtIso": expires,
            "nowIso": now_iso,
            "allowed": allowed,
        }
        if "responseCode" in item and isinstance(item["responseCode"], str):
            case["responseCode"] = item["responseCode"]
        cases.append(case)
    return cases


def _load_credit_rounding_cases() -> list[CreditRoundingCaseFixture]:
    parsed: object = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    assert isinstance(parsed, dict)
    raw_cases = parsed["creditRoundingCases"]
    assert isinstance(raw_cases, list)
    cases: list[CreditRoundingCaseFixture] = []
    for item in raw_cases:
        assert isinstance(item, dict)
        name = item["name"]
        raw_input = item["input"]
        expected = item["expected"]
        assert isinstance(name, str)
        assert isinstance(raw_input, (int, float)) and not isinstance(raw_input, bool)
        assert isinstance(expected, (int, float)) and not isinstance(expected, bool)
        cases.append(
            {
                "name": name,
                "input": float(raw_input),
                "expected": float(expected),
            }
        )
    return cases


def test_credit_policy_fail_closed_and_percent_used() -> None:
    now = datetime(2026, 12, 26, 10, 0, tzinfo=UTC)

    assert evaluate_credit_policy(100.0, "", now) is False
    assert evaluate_credit_policy(0.0, "2026-12-31T23:59:00+05:30", now) is False
    assert evaluate_credit_policy(100.0, "2025-01-01T00:00:00Z", now) is False
    assert evaluate_credit_policy(100.0, "2026-12-31T23:59:00+05:30", now) is True

    # Python booleans and non-finite totals must fail closed rather than coercing to 1 / 0.
    assert evaluate_credit_policy(True, "2026-12-31T23:59:00+05:30", now) is False
    assert evaluate_credit_policy(False, "2026-12-31T23:59:00+05:30", now) is False
    assert percent_used(True, 100.0) == 100.0
    assert percent_used(False, 100.0) == 100.0
    assert percent_used(float("nan"), 100.0) == 100.0
    assert percent_used(float("inf"), 100.0) == 100.0
    assert percent_used(float("-inf"), 100.0) == 100.0
    assert percent_used(25.0, True) == 100.0
    assert percent_used(0.0, 100.0) == 0.0
    assert percent_used(-5.0, 100.0) == 0.0

    assert percent_used(25.0, 100.0) == 25.0
    assert percent_used(150.0, 100.0) == 100.0
    assert percent_used(10.0, 0.0) == 100.0


def test_credit_policy_matches_shared_fixtures() -> None:
    ledger: CreditLedger = InMemoryCreditLedger()
    assert isinstance(ledger, CreditLedger)

    for case in _load_credit_cases():
        now = datetime.fromisoformat(case["nowIso"])
        assert evaluate_credit_policy(case["dailyLimitInr"], case["expiresAtIso"], now) is case[
            "allowed"
        ], case["name"]

        policy: CreditPolicy = {
            "daily_limit_inr": case["dailyLimitInr"],
            "expires_at_iso": case["expiresAtIso"],
            "now": now,
        }
        check = ledger.evaluate_policy(policy)
        assert check["allowed"] is case["allowed"], case["name"]
        expected_code = case.get("responseCode")
        if not case["allowed"] and expected_code is not None:
            assert check.get("response_code") == expected_code, case["name"]


def test_in_memory_credit_ledger_lifecycle() -> None:
    ledger: CreditLedger = InMemoryCreditLedger()
    policy: CreditPolicy = {
        "daily_limit_inr": 100.0,
        "expires_at_iso": "2026-12-31T23:59:00+05:30",
        "now": datetime(2026, 12, 26, 10, 0, tzinfo=UTC),
    }

    r1 = ledger.reserve({"user_id": "usr_1", "estimated_inr": 60.0, "policy": policy})
    assert r1["ok"] is True
    reservation_id = r1.get("reservation_id")
    assert reservation_id is not None

    r2 = ledger.reserve({"user_id": "usr_1", "estimated_inr": 50.0, "policy": policy})
    assert r2["ok"] is False
    assert r2.get("response_code") == "DAILY_CREDIT_LIMIT_REACHED"

    assert ledger.settle(reservation_id, 45.0) is True
    assert ledger.settle(reservation_id, 45.0) is False
    assert ledger.release(reservation_id) is False
    assert abs(ledger.get_percent_used("usr_1", policy)["percent_used"] - 45.0) < 1e-6


def test_in_memory_credit_ledger_invalid_amounts_and_balance_isolation() -> None:
    ledger = InMemoryCreditLedger()
    policy: CreditPolicy = {
        "daily_limit_inr": 100.0,
        "expires_at_iso": "2026-12-31T23:59:00Z",
        "now": datetime(2026, 12, 26, 10, 0, tzinfo=UTC),
    }

    bad_amounts: list[float] = [
        -5.0,
        float("nan"),
        float("inf"),
        float("-inf"),
        True,
        False,
    ]
    for bad_amount in bad_amounts:
        res = ledger.reserve(
            {"user_id": "u_invalid", "estimated_inr": bad_amount, "policy": policy}
        )
        assert res["ok"] is False
        assert res.get("status_code") == 400
        assert res.get("response_code") == "INVALID_CREDIT_AMOUNT"

    # Rejected invalid reservations must not create _balances entries.
    assert "u_invalid:2026-12-26" not in ledger._balances

    # Over-limit reservations must return 429 without inserting an empty _BalanceRecord.
    over_limit = ledger.reserve({"user_id": "u_over", "estimated_inr": 10_000.0, "policy": policy})
    assert over_limit["ok"] is False
    assert over_limit.get("status_code") == 429
    assert over_limit.get("response_code") == "DAILY_CREDIT_LIMIT_REACHED"
    assert "u_over:2026-12-26" not in ledger._balances

    # Invalid settle attempts must leave the reservation retryable.
    valid = ledger.reserve({"user_id": "u_settle", "estimated_inr": 10.0, "policy": policy})
    assert valid["ok"] is True
    reservation_id = valid.get("reservation_id")
    assert reservation_id is not None

    for bad_actual in bad_amounts:
        assert ledger.settle(reservation_id, bad_actual) is False

    assert ledger.settle(reservation_id, 12.0) is True
    assert abs(ledger.get_percent_used("u_settle", policy)["percent_used"] - 12.0) < 1e-6

    # Non-finite stored balance fails closed on both reserve and get_percent_used.
    ledger._balances["u_settle:2026-12-26"].spent_inr = float("nan")
    assert ledger.get_percent_used("u_settle", policy)["percent_used"] == 100.0
    blocked = ledger.reserve({"user_id": "u_settle", "estimated_inr": 1.0, "policy": policy})
    assert blocked["ok"] is False
    assert blocked.get("status_code") == 429
    assert blocked.get("response_code") == "DAILY_CREDIT_LIMIT_REACHED"


def test_in_memory_credit_ledger_four_decimal_rounding_parity() -> None:
    ledger = InMemoryCreditLedger()
    policy: CreditPolicy = {
        "daily_limit_inr": 0.3,
        "expires_at_iso": "2026-12-31T23:59:00Z",
        "now": datetime(2026, 12, 26, 10, 0, tzinfo=UTC),
    }

    r1 = ledger.reserve({"user_id": "u_frac", "estimated_inr": 0.1, "policy": policy})
    r2 = ledger.reserve({"user_id": "u_frac", "estimated_inr": 0.1, "policy": policy})
    r3 = ledger.reserve({"user_id": "u_frac", "estimated_inr": 0.1, "policy": policy})
    assert r1["ok"] is True
    assert r2["ok"] is True
    assert r3["ok"] is True

    r4 = ledger.reserve({"user_id": "u_frac", "estimated_inr": 0.0001, "policy": policy})
    assert r4["ok"] is False
    assert r4.get("status_code") == 429
    assert r4.get("response_code") == "DAILY_CREDIT_LIMIT_REACHED"

    res1_id = r1.get("reservation_id")
    res2_id = r2.get("reservation_id")
    res3_id = r3.get("reservation_id")
    assert res1_id is not None and res2_id is not None and res3_id is not None
    assert ledger.release(res3_id) is True
    assert ledger.settle(res1_id, 0.05) is True
    assert ledger.settle(res2_id, 0.05) is True

    r5 = ledger.reserve({"user_id": "u_frac", "estimated_inr": 0.2, "policy": policy})
    assert r5["ok"] is True
    assert abs(ledger.get_percent_used("u_frac", policy)["percent_used"] - 100.0) < 1e-6


def test_credit_rounding_matches_shared_fixtures_and_allows_boundary_reserve() -> None:
    for case in _load_credit_rounding_cases():
        assert round_inr4(case["input"]) == case["expected"], case["name"]

    ledger = InMemoryCreditLedger()
    policy: CreditPolicy = {
        "daily_limit_inr": 0.3,
        "expires_at_iso": "2026-12-31T23:59:00Z",
        "now": datetime(2026, 12, 26, 10, 0, tzinfo=UTC),
    }
    res = ledger.reserve(
        {"user_id": "u_round_boundary", "estimated_inr": 0.30005, "policy": policy}
    )
    assert res["ok"] is True
