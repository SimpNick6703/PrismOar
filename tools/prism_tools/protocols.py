"""Strict typing.Protocol and TypedDict contracts mirroring PrismOar modular boundaries.

Covers all seven documented boundaries in docs/MODULARITY.md with zero Any types:
AuthProviderConfig, DecisionRouter, ModerationProvider, PromptStore,
CreditLedger, ArchiveSink, and Validator.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from prism_tools.models import (
    BundleFile,
    CartridgeBundle,
    GraphDefinition,
    ValidationResult,
)

# 1. AuthProviderConfig boundary


class ExternalIdentity(TypedDict):
    """Normalized identity returned by an OAuth2/OIDC provider adapter."""

    provider: str
    provider_user_id: str
    display_name: str
    avatar_url: str | None


class OAuthProviderConfigData(TypedDict):
    """Serializable OAuth provider configuration fields."""

    id: str
    display_name: str
    enabled: bool
    authorize_url: str
    token_url: str
    user_info_url: str
    scopes: tuple[str, ...]
    client_id: str
    client_secret: str
    redirect_uri: str
    use_pkce: bool


@runtime_checkable
class AuthProviderConfig(Protocol):
    """Contract for pluggable OAuth2/OIDC provider configurations."""

    @property
    def id(self) -> str: ...

    @property
    def display_name(self) -> str: ...

    @property
    def enabled(self) -> bool: ...

    @property
    def authorize_url(self) -> str: ...

    @property
    def token_url(self) -> str: ...

    @property
    def user_info_url(self) -> str: ...

    @property
    def scopes(self) -> Sequence[str]: ...

    @property
    def client_id(self) -> str: ...

    @property
    def client_secret(self) -> str: ...

    @property
    def redirect_uri(self) -> str: ...

    @property
    def use_pkce(self) -> bool: ...


# 2. DecisionRouter boundary


class DecisionRequest(TypedDict):
    """Input payload for a decision routing classification call."""

    input: str
    candidates: Sequence[str]
    context: NotRequired[str]


class DecisionResult(TypedDict):
    """Validated routing decision with bounded confidence in [0, 1]."""

    route: str
    confidence: float
    reasoning: NotRequired[str]


@runtime_checkable
class DecisionRouter(Protocol):
    """Contract for routing user turns to candidate learning modes or graph branches."""

    def route(self, request: DecisionRequest) -> DecisionResult: ...


# 3. ModerationProvider boundary


ModerationStatusCode = Literal[200, 400, 503]
ModerationResponseCode = Literal["OK", "INPUT_FLAGGED", "MODERATION_UNAVAILABLE"]


class ModerationResult(TypedDict):
    """Verdict returned by an input moderation provider."""

    allowed: bool
    status_code: ModerationStatusCode
    response_code: ModerationResponseCode
    flagged_categories: tuple[str, ...]
    degraded: bool


@runtime_checkable
class ModerationProvider(Protocol):
    """Contract for screening user input prior to model execution."""

    def moderate(self, input_text: str) -> ModerationResult: ...


# 4. PromptStore boundary


class PromptRecord(TypedDict):
    """Published prompt template with allow-listed interpolation variables."""

    slug: str
    content_md: str
    allowed_vars: tuple[str, ...]
    version_id: str


@runtime_checkable
class PromptStore(Protocol):
    """Contract for resolving active published prompt templates by slug."""

    def get_active_prompt(self, slug: str) -> PromptRecord | None: ...

    def render_template(
        self,
        template: str,
        variables: Mapping[str, str],
        allowed_vars: Sequence[str],
    ) -> str: ...


# 5. CreditLedger boundary


CreditPolicyResponseCode = Literal[
    "HOSTED_CREDITS_DISABLED",
    "HOSTED_CREDITS_EXPIRED",
]
ReserveErrorCode = Literal[
    "INVALID_CREDIT_AMOUNT",
    "HOSTED_CREDITS_DISABLED",
    "HOSTED_CREDITS_EXPIRED",
    "DAILY_CREDIT_LIMIT_REACHED",
]


class CreditPolicy(TypedDict):
    """Daily hosted INR credit cap and expiry boundary."""

    daily_limit_inr: float
    expires_at_iso: str
    now: datetime


class CreditPolicyCheck(TypedDict):
    """Outcome of checking whether hosted credits are currently enabled."""

    allowed: bool
    response_code: NotRequired[CreditPolicyResponseCode]


class ReserveInput(TypedDict):
    """Request to reserve hosted INR credits for a user action."""

    user_id: str
    estimated_inr: float
    policy: CreditPolicy
    is_byok: NotRequired[bool]


class ReserveResult(TypedDict):
    """Outcome of an atomic credit reservation attempt."""

    ok: bool
    exempt: NotRequired[bool]
    reservation_id: NotRequired[str]
    status_code: NotRequired[Literal[400, 402, 429]]
    response_code: NotRequired[ReserveErrorCode]


class CreditPercentStatus(TypedDict):
    """Bounded percentage of daily hosted credits consumed."""

    percent_used: float


@runtime_checkable
class CreditLedger(Protocol):
    """Contract for atomic daily INR credit reservation, settlement, and release."""

    def evaluate_policy(self, policy: CreditPolicy) -> CreditPolicyCheck: ...

    def reserve(self, request: ReserveInput) -> ReserveResult: ...

    def settle(self, reservation_id: str, actual_inr: float) -> bool: ...

    def release(self, reservation_id: str) -> bool: ...

    def get_percent_used(self, user_id: str, policy: CreditPolicy) -> CreditPercentStatus: ...


# 6. ArchiveSink boundary


WalOperation = Literal["UPSERT", "DELETE"]


class WalOutboxRow(TypedDict):
    """Single write-ahead log outbox entry scheduled for archive replication."""

    seq: int
    table_name: str
    row_pk: str
    op: WalOperation
    payload_json: str
    created_at: int


class ArchivePushResult(TypedDict):
    """Result of pushing a batch of WAL outbox rows to an archive sink."""

    ok: bool
    synced_up_to_seq: NotRequired[int]
    error: NotRequired[str]


@runtime_checkable
class ArchiveSink(Protocol):
    """Contract for replicating WAL outbox batches to an external archive."""

    def push_batch(self, rows: Sequence[WalOutboxRow]) -> ArchivePushResult: ...


# 7. Validator boundary


@runtime_checkable
class Validator(Protocol):
    """Contract for cartridge path, file, graph, and bundle validation."""

    def validate_safe_doc_path(self, file_path: str) -> ValidationResult: ...

    def validate_file_entry(self, entry: BundleFile) -> ValidationResult: ...

    def validate_graph(self, graph: GraphDefinition) -> ValidationResult: ...

    def validate_bundle(self, bundle: CartridgeBundle) -> ValidationResult: ...
