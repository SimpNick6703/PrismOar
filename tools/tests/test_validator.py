from __future__ import annotations

import json
import math
from pathlib import Path
from typing import NotRequired, TypedDict, cast

from prism_tools.entropy import normalized_entropy, shannon_entropy
from prism_tools.models import (
    BundleFile,
    CartridgeBundle,
    GraphDefinition,
    GraphEdge,
    GraphNode,
    LearningModeId,
)
from prism_tools.protocols import Validator
from prism_tools.validator import (
    CartridgeValidator,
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
    code: NotRequired[str | None]


class LineCountFixture(TypedDict):
    name: str
    text: str
    lines: int


class BinarySampleFixture(TypedDict):
    name: str
    content: str
    valid: bool
    code: NotRequired[str | None]


class GraphCaseFixture(TypedDict):
    name: str
    mode: str
    nodes: list[GraphNode]
    edges: list[GraphEdge]
    valid: bool
    code: NotRequired[str | None]


class BundleCaseFixture(TypedDict):
    name: str
    id: str
    title: str
    mode: str
    files: NotRequired[list[BundleFile]]
    valid: bool
    code: NotRequired[str | None]


class EntropyCaseFixture(TypedDict):
    name: str
    weights: list[float]
    shannon: float
    normalized: float


class SchemaFixtures(TypedDict):
    limits: LimitsFixture
    pathCases: list[PathCaseFixture]
    lineCountCases: list[LineCountFixture]
    modes: list[str]
    binarySamples: list[BinarySampleFixture]
    graphCases: list[GraphCaseFixture]
    bundleCases: list[BundleCaseFixture]
    entropyCases: list[EntropyCaseFixture]


def _expect_dict(value: object, label: str) -> dict[str, object]:
    assert isinstance(value, dict), f"Expected dict for {label}"
    out: dict[str, object] = {}
    for k, v in value.items():
        assert isinstance(k, str), f"Expected str key in {label}"
        out[k] = v
    return out


def _expect_list(value: object, label: str) -> list[object]:
    assert isinstance(value, list), f"Expected list for {label}"
    return list(value)


def _expect_str(value: object, label: str) -> str:
    assert isinstance(value, str), f"Expected str for {label}"
    return value


def _expect_bool(value: object, label: str) -> bool:
    assert isinstance(value, bool), f"Expected bool for {label}"
    return value


def _expect_int(value: object, label: str) -> int:
    assert isinstance(value, int) and not isinstance(value, bool), f"Expected int for {label}"
    return value


def _expect_float(value: object, label: str) -> float:
    assert isinstance(value, (int, float)) and not isinstance(value, bool), (
        f"Expected float for {label}"
    )
    return float(value)


def _expect_optional_code(raw: dict[str, object], label: str) -> str | None:
    if "code" not in raw:
        return None
    val = raw["code"]
    if val is None:
        return None
    return _expect_str(val, f"{label}.code")


def _load_fixtures() -> SchemaFixtures:
    parsed: object = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    root = _expect_dict(parsed, "root")

    raw_limits = _expect_dict(root["limits"], "limits")
    limits: LimitsFixture = {
        "maxFileBytes": _expect_int(raw_limits["maxFileBytes"], "limits.maxFileBytes"),
        "maxBundleBytes": _expect_int(raw_limits["maxBundleBytes"], "limits.maxBundleBytes"),
        "maxNodes": _expect_int(raw_limits["maxNodes"], "limits.maxNodes"),
        "maxEdges": _expect_int(raw_limits["maxEdges"], "limits.maxEdges"),
        "maxDiffLines": _expect_int(raw_limits["maxDiffLines"], "limits.maxDiffLines"),
        "maxExportLines": _expect_int(raw_limits["maxExportLines"], "limits.maxExportLines"),
    }

    path_cases: list[PathCaseFixture] = []
    for item in _expect_list(root["pathCases"], "pathCases"):
        d = _expect_dict(item, "pathCase")
        pc: PathCaseFixture = {
            "name": _expect_str(d["name"], "pathCase.name"),
            "path": _expect_str(d["path"], "pathCase.path"),
            "valid": _expect_bool(d["valid"], "pathCase.valid"),
        }
        code = _expect_optional_code(d, "pathCase")
        if code is not None:
            pc["code"] = code
        path_cases.append(pc)

    line_cases: list[LineCountFixture] = []
    for item in _expect_list(root["lineCountCases"], "lineCountCases"):
        d = _expect_dict(item, "lineCountCase")
        line_cases.append(
            {
                "name": _expect_str(d["name"], "lineCountCase.name"),
                "text": _expect_str(d["text"], "lineCountCase.text"),
                "lines": _expect_int(d["lines"], "lineCountCase.lines"),
            }
        )

    modes = [_expect_str(m, "modes[]") for m in _expect_list(root["modes"], "modes")]

    binary_samples: list[BinarySampleFixture] = []
    for item in _expect_list(root["binarySamples"], "binarySamples"):
        d = _expect_dict(item, "binarySample")
        bs: BinarySampleFixture = {
            "name": _expect_str(d["name"], "binarySample.name"),
            "content": _expect_str(d["content"], "binarySample.content"),
            "valid": _expect_bool(d["valid"], "binarySample.valid"),
        }
        code = _expect_optional_code(d, "binarySample")
        if code is not None:
            bs["code"] = code
        binary_samples.append(bs)

    graph_cases: list[GraphCaseFixture] = []
    for item in _expect_list(root["graphCases"], "graphCases"):
        d = _expect_dict(item, "graphCase")
        nodes: list[GraphNode] = []
        for raw_node in _expect_list(d["nodes"], "graphCase.nodes"):
            nd = _expect_dict(raw_node, "graphNode")
            nodes.append(
                {
                    "id": _expect_str(nd["id"], "graphNode.id"),
                    "label": _expect_str(nd["label"], "graphNode.label"),
                    "kind": _expect_str(nd["kind"], "graphNode.kind"),
                }
            )
        edges: list[GraphEdge] = []
        for raw_edge in _expect_list(d["edges"], "graphCase.edges"):
            ed = _expect_dict(raw_edge, "graphEdge")
            edges.append(
                {
                    "src": _expect_str(ed["src"], "graphEdge.src"),
                    "dst": _expect_str(ed["dst"], "graphEdge.dst"),
                    "label": _expect_str(ed["label"], "graphEdge.label"),
                    "probability": _expect_float(ed["probability"], "graphEdge.probability"),
                }
            )
        gc: GraphCaseFixture = {
            "name": _expect_str(d["name"], "graphCase.name"),
            "mode": _expect_str(d["mode"], "graphCase.mode"),
            "nodes": nodes,
            "edges": edges,
            "valid": _expect_bool(d["valid"], "graphCase.valid"),
        }
        code = _expect_optional_code(d, "graphCase")
        if code is not None:
            gc["code"] = code
        graph_cases.append(gc)

    bundle_cases: list[BundleCaseFixture] = []
    for item in _expect_list(root["bundleCases"], "bundleCases"):
        d = _expect_dict(item, "bundleCase")
        bc: BundleCaseFixture = {
            "name": _expect_str(d["name"], "bundleCase.name"),
            "id": _expect_str(d["id"], "bundleCase.id"),
            "title": _expect_str(d["title"], "bundleCase.title"),
            "mode": _expect_str(d["mode"], "bundleCase.mode"),
            "valid": _expect_bool(d["valid"], "bundleCase.valid"),
        }
        code = _expect_optional_code(d, "bundleCase")
        if code is not None:
            bc["code"] = code
        if "files" in d:
            files: list[BundleFile] = []
            for raw_file in _expect_list(d["files"], "bundleCase.files"):
                fd = _expect_dict(raw_file, "bundleFile")
                files.append(
                    {
                        "path": _expect_str(fd["path"], "bundleFile.path"),
                        "content": _expect_str(fd["content"], "bundleFile.content"),
                    }
                )
            bc["files"] = files
        bundle_cases.append(bc)

    entropy_cases: list[EntropyCaseFixture] = []
    for item in _expect_list(root["entropyCases"], "entropyCases"):
        d = _expect_dict(item, "entropyCase")
        weights = [
            _expect_float(w, "entropyCase.weights[]")
            for w in _expect_list(d["weights"], "entropyCase.weights")
        ]
        entropy_cases.append(
            {
                "name": _expect_str(d["name"], "entropyCase.name"),
                "weights": weights,
                "shannon": _expect_float(d["shannon"], "entropyCase.shannon"),
                "normalized": _expect_float(d["normalized"], "entropyCase.normalized"),
            }
        )

    return {
        "limits": limits,
        "pathCases": path_cases,
        "lineCountCases": line_cases,
        "modes": modes,
        "binarySamples": binary_samples,
        "graphCases": graph_cases,
        "bundleCases": bundle_cases,
        "entropyCases": entropy_cases,
    }


def test_paths_match_shared_fixtures() -> None:
    fixtures = _load_fixtures()
    for case in fixtures["pathCases"]:
        result = validate_safe_doc_path(case["path"])
        assert result["valid"] is case["valid"], case["name"]
        expected_code = case.get("code")
        if not case["valid"] and expected_code is not None:
            assert result.get("code") == expected_code, case["name"]


def test_line_counts_match_shared_fixtures() -> None:
    fixtures = _load_fixtures()
    for case in fixtures["lineCountCases"]:
        assert count_lines(case["text"]) == case["lines"], case["name"]


def test_binary_content_rejected() -> None:
    fixtures = _load_fixtures()
    for sample in fixtures["binarySamples"]:
        entry: BundleFile = {"path": "notes/check.md", "content": sample["content"]}
        result = validate_file_entry(entry)
        assert result["valid"] is sample["valid"], sample["name"]
        expected_code = sample.get("code")
        if not sample["valid"] and expected_code is not None:
            assert result.get("code") == expected_code, sample["name"]


def test_graph_cases_match_shared_fixtures() -> None:
    fixtures = _load_fixtures()
    for case in fixtures["graphCases"]:
        graph: GraphDefinition = {
            "nodes": case["nodes"],
            "edges": case["edges"],
        }
        result = validate_graph(graph)
        assert result["valid"] is case["valid"], case["name"]
        expected_code = case.get("code")
        if not case["valid"] and expected_code is not None:
            assert result.get("code") == expected_code, case["name"]


def test_graph_rejects_bool_probability() -> None:
    graph_true: GraphDefinition = {
        "nodes": [
            {"id": "a", "label": "A", "kind": "symptom"},
            {"id": "b", "label": "B", "kind": "terminal"},
        ],
        "edges": [{"src": "a", "dst": "b", "label": "go", "probability": True}],
    }
    res = validate_graph(graph_true)
    assert res["valid"] is False
    assert res.get("code") == "INVALID_PROBABILITY"


def test_bundle_cases_match_shared_fixtures() -> None:
    fixtures = _load_fixtures()
    for case in fixtures["bundleCases"]:
        bundle: CartridgeBundle = {
            "id": case["id"],
            "title": case["title"],
            "mode": cast(LearningModeId, case["mode"]),
            "graph": {
                "nodes": [{"id": "start", "label": "Start", "kind": "symptom"}],
                "edges": [],
            },
            "files": case.get("files", []),
        }
        result = validate_bundle(bundle)
        assert result["valid"] is case["valid"], case["name"]
        expected_code = case.get("code")
        if not case["valid"] and expected_code is not None:
            assert result.get("code") == expected_code, case["name"]


def test_size_and_line_caps() -> None:
    limits = _load_fixtures()["limits"]
    big_file = validate_file_entry(
        {"path": "notes/big.md", "content": "x" * (limits["maxFileBytes"] + 1)}
    )
    assert big_file["valid"] is False
    assert big_file.get("code") == "FILE_TOO_LARGE"

    big_diff = validate_file_entry(
        {
            "path": "patches/big.diff",
            "content": "\n".join(f"+{i}" for i in range(limits["maxDiffLines"] + 1)),
        }
    )
    assert big_diff["valid"] is False
    assert big_diff.get("code") == "DIFF_TOO_LONG"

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
    assert res.get("code") == "EXPORT_TOO_MANY_LINES"

    chunk = "a" * limits["maxFileBytes"]
    chunk_count = (limits["maxBundleBytes"] // limits["maxFileBytes"]) + 1
    oversized_bundle: CartridgeBundle = {
        "id": "b-large",
        "title": "Too Large",
        "mode": "diagnose",
        "graph": {"nodes": [{"id": "n1", "label": "Start", "kind": "symptom"}], "edges": []},
        "files": [{"path": f"notes/chunk-{i}.md", "content": chunk} for i in range(chunk_count)],
    }
    oversized_res = validate_bundle(oversized_bundle)
    assert oversized_res["valid"] is False
    assert oversized_res.get("code") == "BUNDLE_TOO_LARGE"


def test_graph_node_and_edge_caps() -> None:
    limits = _load_fixtures()["limits"]
    too_many_nodes: GraphDefinition = {
        "nodes": [
            {"id": f"n{i}", "label": f"Node {i}", "kind": "symptom"}
            for i in range(limits["maxNodes"] + 1)
        ],
        "edges": [],
    }
    nodes_res = validate_graph(too_many_nodes)
    assert nodes_res["valid"] is False
    assert nodes_res.get("code") == "TOO_MANY_NODES"

    too_many_edges: GraphDefinition = {
        "nodes": [
            {"id": "a", "label": "A", "kind": "symptom"},
            {"id": "b", "label": "B", "kind": "terminal"},
        ],
        "edges": [
            {"src": "a", "dst": "b", "label": f"e{i}", "probability": 0.5}
            for i in range(limits["maxEdges"] + 1)
        ],
    }
    edges_res = validate_graph(too_many_edges)
    assert edges_res["valid"] is False
    assert edges_res.get("code") == "TOO_MANY_EDGES"


def test_entropy_and_bool_rejection() -> None:
    assert shannon_entropy([]) == 0.0
    assert shannon_entropy([1.0, 0.0]) == 0.0
    assert abs(shannon_entropy([0.5, 0.5]) - 1.0) < 1e-6
    assert abs(normalized_entropy([0.25, 0.25, 0.25, 0.25]) - 1.0) < 1e-6

    # Python booleans must not coerce to 1.0 / 0.0.
    assert shannon_entropy([True, True]) == 0.0
    assert normalized_entropy([True, True]) == 0.0

    for case in _load_fixtures()["entropyCases"]:
        h = shannon_entropy(case["weights"])
        nh = normalized_entropy(case["weights"])
        assert math.isfinite(h), case["name"]
        assert math.isfinite(nh), case["name"]
        assert abs(h - case["shannon"]) < 1e-6, case["name"]
        assert abs(nh - case["normalized"]) < 1e-6, case["name"]


def test_cartridge_validator_conforms_to_protocol() -> None:
    validator: Validator = CartridgeValidator()
    assert isinstance(validator, Validator)
    assert validator.validate_safe_doc_path("notes/ok.md")["valid"] is True
    assert validator.validate_safe_doc_path("notes\n/foo.md").get("code") == "PATH_TRAVERSAL"
