"""Daily INR hosted credit policy helpers mirroring src/worker/credits.ts."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal
from uuid import uuid4

from prism_tools.protocols import (
    CreditPercentStatus,
    CreditPolicy,
    CreditPolicyCheck,
    ReserveInput,
    ReserveResult,
)

_STRICT_ISO_TZ_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})$"
)


def _is_valid_number(value: float) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def round_inr4(value: float) -> float:
    """Round finite INR values to 4 decimals using IEEE-754 binary float semantics."""
    if not _is_valid_number(value) or abs(value) >= 1e15:
        return float(value)
    rounded = float(
        Decimal.from_float(float(value)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    )
    return 0.0 if rounded == 0.0 else rounded


_round_inr4 = round_inr4


def _truncate_to_milliseconds(value: datetime) -> datetime:
    return value.replace(microsecond=(value.microsecond // 1000) * 1000)


def _parse_strict_iso_with_timezone(value: str) -> datetime | None:
    trimmed = value.strip()
    if not _STRICT_ISO_TZ_RE.match(trimmed):
        return None
    try:
        parsed = datetime.fromisoformat(trimmed)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return _truncate_to_milliseconds(parsed)


def _evaluate_credit_policy_detail(
    daily_limit_inr: float,
    expires_at_iso: str,
    now: datetime,
) -> CreditPolicyCheck:
    if not _is_valid_number(daily_limit_inr) or daily_limit_inr <= 0.0:
        return {"allowed": False, "response_code": "HOSTED_CREDITS_DISABLED"}
    if not isinstance(expires_at_iso, str) or not expires_at_iso.strip():
        return {"allowed": False, "response_code": "HOSTED_CREDITS_DISABLED"}
    if not isinstance(now, datetime):
        return {"allowed": False, "response_code": "HOSTED_CREDITS_DISABLED"}
    expires = _parse_strict_iso_with_timezone(expires_at_iso)
    if expires is None:
        return {"allowed": False, "response_code": "HOSTED_CREDITS_DISABLED"}
    now_utc = _truncate_to_milliseconds(
        now if now.tzinfo is not None else now.replace(tzinfo=UTC)
    )
    if now_utc >= expires:
        return {"allowed": False, "response_code": "HOSTED_CREDITS_EXPIRED"}
    return {"allowed": True}


def evaluate_credit_policy(daily_limit_inr: float, expires_at_iso: str, now: datetime) -> bool:
    """Return True only when limit is positive and expiry timestamp is in the future.

    Example:
        >>> evaluate_credit_policy(100.0, "2026-12-31T23:59:00+05:30", now)
        True
    """
    return _evaluate_credit_policy_detail(daily_limit_inr, expires_at_iso, now)["allowed"]


def percent_used(total_used_inr: float, daily_limit_inr: float) -> float:
    """Return bounded percentage [0, 100] of daily hosted credits consumed.

    Example:
        >>> percent_used(25.0, 100.0)
        25.0
    """
    if not _is_valid_number(daily_limit_inr) or daily_limit_inr <= 0.0:
        return 100.0
    if not _is_valid_number(total_used_inr):
        return 100.0
    if total_used_inr <= 0.0:
        return 0.0
    return min(100.0, (float(total_used_inr) / float(daily_limit_inr)) * 100.0)


@dataclass
class _ReservationRecord:
    user_id: str
    usage_date: str
    estimated_inr: float
    status: Literal["reserved", "settled", "released"]


@dataclass
class _BalanceRecord:
    spent_inr: float = 0.0
    reserved_inr: float = 0.0


def _utc_date_key(now: datetime) -> str:
    now_utc = now.astimezone(UTC) if now.tzinfo is not None else now.replace(tzinfo=UTC)
    return now_utc.strftime("%Y-%m-%d")


class InMemoryCreditLedger:
    """In-memory atomic daily INR credit ledger conforming to protocols.CreditLedger."""

    def __init__(self) -> None:
        self._balances: dict[str, _BalanceRecord] = {}
        self._reservations: dict[str, _ReservationRecord] = {}

    def _balance_key(self, user_id: str, usage_date: str) -> str:
        return f"{user_id}:{usage_date}"

    def evaluate_policy(self, policy: CreditPolicy) -> CreditPolicyCheck:
        return _evaluate_credit_policy_detail(
            policy["daily_limit_inr"],
            policy["expires_at_iso"],
            policy["now"],
        )

    def reserve(self, request: ReserveInput) -> ReserveResult:
        if request.get("is_byok") is True:
            return {"ok": True, "exempt": True, "reservation_id": "byok-exempt"}
        policy = request["policy"]
        policy_check = self.evaluate_policy(policy)
        if not policy_check["allowed"]:
            return {
                "ok": False,
                "status_code": 402,
                "response_code": policy_check.get("response_code", "HOSTED_CREDITS_DISABLED"),
            }
        raw_est = request["estimated_inr"]
        if not _is_valid_number(raw_est) or raw_est < 0.0:
            return {
                "ok": False,
                "status_code": 400,
                "response_code": "INVALID_CREDIT_AMOUNT",
            }
        estimated = _round_inr4(float(raw_est))
        usage_date = _utc_date_key(policy["now"])
        b_key = self._balance_key(request["user_id"], usage_date)
        existing_bal = self._balances.get(b_key)
        bal = existing_bal if existing_bal is not None else _BalanceRecord()
        if (
            not _is_valid_number(bal.spent_inr)
            or not _is_valid_number(bal.reserved_inr)
            or _round_inr4(bal.spent_inr + bal.reserved_inr + estimated)
            > _round_inr4(policy["daily_limit_inr"])
        ):
            return {
                "ok": False,
                "status_code": 429,
                "response_code": "DAILY_CREDIT_LIMIT_REACHED",
            }
        bal.reserved_inr = _round_inr4(bal.reserved_inr + estimated)
        self._balances[b_key] = bal
        reservation_id = str(uuid4())
        self._reservations[reservation_id] = _ReservationRecord(
            user_id=request["user_id"],
            usage_date=usage_date,
            estimated_inr=estimated,
            status="reserved",
        )
        return {"ok": True, "exempt": False, "reservation_id": reservation_id}

    def settle(self, reservation_id: str, actual_inr: float) -> bool:
        if not _is_valid_number(actual_inr) or actual_inr < 0.0:
            return False
        res = self._reservations.get(reservation_id)
        if res is None or res.status != "reserved":
            return False
        res.status = "settled"
        actual = _round_inr4(float(actual_inr))
        bal = self._balances.get(self._balance_key(res.user_id, res.usage_date))
        if bal is not None:
            bal.reserved_inr = _round_inr4(max(0.0, bal.reserved_inr - res.estimated_inr))
            bal.spent_inr = _round_inr4(bal.spent_inr + actual)
        return True

    def release(self, reservation_id: str) -> bool:
        res = self._reservations.get(reservation_id)
        if res is None or res.status != "reserved":
            return False
        res.status = "released"
        bal = self._balances.get(self._balance_key(res.user_id, res.usage_date))
        if bal is not None:
            bal.reserved_inr = _round_inr4(max(0.0, bal.reserved_inr - res.estimated_inr))
        return True

    def get_percent_used(self, user_id: str, policy: CreditPolicy) -> CreditPercentStatus:
        daily_limit = policy["daily_limit_inr"]
        if not _is_valid_number(daily_limit) or daily_limit <= 0.0:
            return {"percent_used": 100.0}
        if not isinstance(policy["now"], datetime):
            return {"percent_used": 100.0}
        bal = self._balances.get(self._balance_key(user_id, _utc_date_key(policy["now"])))
        if bal is None:
            return {"percent_used": 0.0}
        return {
            "percent_used": percent_used(
                _round_inr4(bal.spent_inr + bal.reserved_inr), daily_limit
            )
        }
