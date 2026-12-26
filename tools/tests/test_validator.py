from __future__ import annotations

import json
from pathlib import Path
from typing import TypedDict

from prism_tools.entropy import normalized_entropy, shannon_entropy
from prism_tools.models import BundleFile, CartridgeBundle, GraphDefinition, GraphEdge, GraphNode
from prism_tools.validator import (
    count_lines,
    validate_bundle,
    validate_file_entry,
    validate_graph,
    validate_safe_doc_path,
)

FIXTURE_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "schema-cases.json"


class LimitsFixture(TypedDict):
    maxFileBytes: int
    maxBundleBytes: int
    maxNodes: int
    maxEdges: int
    maxDiffLines: int
    maxExportLines: int


class PathCaseFixture(TypedDict):
    name: str
    path: str
    valid: bool
    code: str | None


class LineCountFixture(TypedDict):
    name: str
    text: str
    lines: int


class BinarySampleFixture(TypedDict):
    name: str
    content: str
    valid: bool
    code: str | None


class GraphCaseFixture(TypedDict):
    name: str
    mode: str
    nodes: list[GraphNode]
    edges: list[GraphEdge]
    valid: bool
    code: str | None


def _load_fixtures() -> dict[str, object]:
    return dict(json.loads(FIXTURE_PATH.read_text(encoding="utf-8")))


def test_paths_match_shared_fixtures() -> None:
    raw = _load_fixtures()
    path_cases = raw["pathCases"]
    assert isinstance(path_cases, list)
    for case in path_cases:
        result = validate_safe_doc_path(str(case["path"]))
        assert result["valid"] is bool(case["valid"]), case["name"]
        if not bool(case["valid"]) and case.get("code") is not None:
            assert result["code"] == case["code"], case["name"]


def test_line_counts_match_shared_fixtures() -> None:
    raw = _load_fixtures()
    line_cases = raw["lineCountCases"]
    assert isinstance(line_cases, list)
    for case in line_cases:
        assert count_lines(str(case["text"])) == int(case["lines"]), case["name"]


def test_binary_content_rejected() -> None:
    raw = _load_fixtures()
    samples = raw["binarySamples"]
    assert isinstance(samples, list)
    for sample in samples:
        entry: BundleFile = {"path": "notes/check.md", "content": str(sample["content"])}
        result = validate_file_entry(entry)
        assert result["valid"] is bool(sample["valid"]), sample["name"]
        if not bool(sample["valid"]) and sample.get("code") is not None:
            assert result["code"] == sample["code"], sample["name"]


def test_graph_cases_match_shared_fixtures() -> None:
    raw = _load_fixtures()
    graph_cases = raw["graphCases"]
    assert isinstance(graph_cases, list)
    for case in graph_cases:
        graph: GraphDefinition = {
            "nodes": list(case["nodes"]),
            "edges": list(case["edges"]),
        }
        result = validate_graph(graph)
        assert result["valid"] is bool(case["valid"]), case["name"]
        if not bool(case["valid"]) and case.get("code") is not None:
            assert result["code"] == case["code"], case["name"]


def test_size_and_line_caps() -> None:
    big_file = validate_file_entry({"path": "notes/big.md", "content": "x" * 262_145})
    assert big_file["valid"] is False
    assert big_file["code"] == "FILE_TOO_LARGE"

    big_diff = validate_file_entry(
        {"path": "patches/big.diff", "content": "\n".join(f"+{i}" for i in range(501))}
    )
    assert big_diff["valid"] is False
    assert big_diff["code"] == "DIFF_TOO_LONG"

    bundle: CartridgeBundle = {
        "id": "b1",
        "title": "Too Long",
        "mode": "diagnose",
        "graph": {"nodes": [{"id": "n1", "label": "Start", "kind": "symptom"}], "edges": []},
        "files": [
            {"path": "notes/a.md", "content": "\n".join(f"a{i}" for i in range(1200))},
            {"path": "notes/b.md", "content": "\n".join(f"b{i}" for i in range(900))},
        ],
    }
    res = validate_bundle(bundle)
    assert res["valid"] is False
    assert res["code"] == "EXPORT_TOO_MANY_LINES"


def test_entropy() -> None:
    assert shannon_entropy([]) == 0.0
    assert shannon_entropy([1.0, 0.0]) == 0.0
    assert abs(shannon_entropy([0.5, 0.5]) - 1.0) < 1e-6
    assert abs(normalized_entropy([0.25, 0.25, 0.25, 0.25]) - 1.0) < 1e-6
