"""Strict typed domain models mirroring src/shared/cartridge-schema.ts."""

from __future__ import annotations

from typing import Literal, NotRequired, TypedDict

LearningModeId = Literal["diagnose", "guided_chat", "quest"]


class GraphNode(TypedDict):
    """Single node inside a decision graph."""

    id: str
    label: str
    kind: str


class GraphEdge(TypedDict):
    """Directed edge linking two graph nodes with a calibrated probability."""

    src: str
    dst: str
    label: str
    probability: float


class GraphDefinition(TypedDict):
    """Decision graph structure consisting of nodes and directed edges."""

    nodes: list[GraphNode]
    edges: list[GraphEdge]


class BundleFile(TypedDict):
    """Single UTF-8 text or documentation file in a cartridge bundle."""

    path: str
    content: str


class CartridgeBundle(TypedDict):
    """Portable bundle shared by starters, imports, and Git exports."""

    id: str
    title: str
    mode: LearningModeId
    graph: GraphDefinition
    files: list[BundleFile]


class ValidationResult(TypedDict):
    """Outcome of validating a path, file entry, graph, or full bundle."""

    valid: bool
    code: NotRequired[str]
    message: NotRequired[str]
