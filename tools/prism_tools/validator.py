"""Bundle, graph, path, and line-cap validator mirroring src/shared/cartridge-schema.ts."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

from prism_tools.models import (
    BundleFile,
    CartridgeBundle,
    GraphDefinition,
    ValidationResult,
)

ALLOWED_LEARNING_MODES: tuple[str, ...] = ("diagnose", "guided_chat", "quest")
ALLOWED_DOC_EXTENSIONS: tuple[str, ...] = (".md", ".json", ".txt", ".log", ".diff")

MAX_FILE_BYTES = 262_144
MAX_BUNDLE_BYTES = 5_242_880
MAX_NODES = 100
MAX_EDGES = 300
MAX_DIFF_LINES = 500
MAX_EXPORT_LINES = 2_000

_SAFE_SEGMENT_RE = re.compile(r"\A[A-Za-z0-9._-]+\Z")
_WIN_DRIVE_RE = re.compile(r"\A[A-Za-z]:")
_BLANK_ONLY_RE = re.compile(
    r"\A[\t\n\x0b\x0c\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*\Z"
)


def _is_blank_text(value: str) -> bool:
    return _BLANK_ONLY_RE.fullmatch(value) is not None


def _has_control_char(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _ok() -> ValidationResult:
    return {"valid": True}


def _fail(code: str, message: str) -> ValidationResult:
    return {"valid": False, "code": code, "message": message}


def _get_extension(file_path: str) -> str:
    last_slash = max(file_path.rfind("/"), file_path.rfind("\\"))
    base = file_path[last_slash + 1 :]
    dot = base.rfind(".")
    if dot <= 0:
        return ""
    return base[dot:].lower()


def count_lines(text: str) -> int:
    """Count logical lines consistently across LF and CRLF inputs.

    Example:
        >>> count_lines("a\\r\\nb\\n")
        2
    """
    if not text:
        return 0
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    without_trailing = normalized[:-1] if normalized.endswith("\n") else normalized
    if not without_trailing:
        return 0
    return len(without_trailing.split("\n"))


def validate_safe_doc_path(file_path: str) -> ValidationResult:
    """Validate relative text/doc paths against traversal and disallowed extensions.

    Example:
        >>> validate_safe_doc_path("nodes/root-cause.md")["valid"]
        True
    """
    if _is_blank_text(file_path):
        return _fail("INVALID_PATH", "File path cannot be empty.")
    if "\0" in file_path or _has_control_char(file_path):
        return _fail("PATH_TRAVERSAL", "Control characters are forbidden in file paths.")
    if file_path.startswith(("/", "\\")) or _WIN_DRIVE_RE.match(file_path):
        return _fail("PATH_TRAVERSAL", "Absolute paths are forbidden.")
    if "\\" in file_path:
        return _fail("PATH_TRAVERSAL", "Backslashes are forbidden in bundle paths.")
    for segment in file_path.split("/"):
        if not segment or segment in {".", ".."} or _SAFE_SEGMENT_RE.fullmatch(segment) is None:
            return _fail("PATH_TRAVERSAL", "Path contains invalid or traversal segments.")
    ext = _get_extension(file_path)
    if ext not in ALLOWED_DOC_EXTENSIONS:
        return _fail("DISALLOWED_EXTENSION", f'Extension "{ext or "(none)"}" is not permitted.')
    return _ok()


@dataclass(frozen=True, slots=True)
class _FileEntryOk:
    byte_length: int
    line_count: int | None


@dataclass(frozen=True, slots=True)
class _FileEntryError:
    result: ValidationResult


_FileEntryOutcome = _FileEntryOk | _FileEntryError


def _validate_file_entry_with_metrics(entry: BundleFile) -> _FileEntryOutcome:
    path_result = validate_safe_doc_path(entry["path"])
    if not path_result["valid"]:
        return _FileEntryError(result=path_result)
    content = entry["content"]
    if "\0" in content:
        return _FileEntryError(
            result=_fail("BINARY_CONTENT", "Binary null bytes are not allowed in text files.")
        )
    byte_length = len(content.encode("utf-8"))
    if byte_length > MAX_FILE_BYTES:
        return _FileEntryError(
            result=_fail("FILE_TOO_LARGE", f"File exceeds {MAX_FILE_BYTES} bytes.")
        )
    if _get_extension(entry["path"]) == ".diff":
        line_count = count_lines(content)
        if line_count > MAX_DIFF_LINES:
            return _FileEntryError(
                result=_fail("DIFF_TOO_LONG", f"Diff exceeds {MAX_DIFF_LINES} lines.")
            )
        return _FileEntryOk(byte_length=byte_length, line_count=line_count)
    return _FileEntryOk(byte_length=byte_length, line_count=None)


def validate_file_entry(entry: BundleFile) -> ValidationResult:
    """Validate a single file entry for path safety, binary bytes, byte size, and diff lines.

    Example:
        >>> validate_file_entry({"path": "notes/a.md", "content": "# Hello\\n"})["valid"]
        True
    """
    outcome = _validate_file_entry_with_metrics(entry)
    if isinstance(outcome, _FileEntryError):
        return outcome.result
    return _ok()


def validate_graph(graph: GraphDefinition) -> ValidationResult:
    """Validate graph caps, uniqueness, edge targets, probabilities, and acyclicity.

    Example:
        >>> validate_graph({"nodes": [{"id": "a", "label": "A", "kind": "start"}], "edges": []})
        {'valid': True}
    """
    nodes = graph["nodes"]
    edges = graph["edges"]
    if not nodes:
        return _fail("EMPTY_GRAPH", "Graph must contain at least one node.")
    if len(nodes) > MAX_NODES:
        return _fail("TOO_MANY_NODES", f"Graph exceeds {MAX_NODES} nodes.")
    if len(edges) > MAX_EDGES:
        return _fail("TOO_MANY_EDGES", f"Graph exceeds {MAX_EDGES} edges.")

    node_ids: set[str] = set()
    adjacency: dict[str, list[str]] = {}
    for node in nodes:
        node_id = node["id"]
        if _is_blank_text(node_id) or _has_control_char(node_id) or node_id in node_ids:
            return _fail("INVALID_NODE_ID", f'Invalid or duplicate node ID "{node_id}".')
        node_ids.add(node_id)
        adjacency[node_id] = []

    for edge in edges:
        src = edge["src"]
        dst = edge["dst"]
        prob = edge["probability"]
        if src not in node_ids or dst not in node_ids:
            return _fail("DANGLING_EDGE", f'Edge "{src}" -> "{dst}" references a missing node.')
        if (
            isinstance(prob, bool)
            or not isinstance(prob, (int, float))
            or not math.isfinite(prob)
            or prob < 0.0
            or prob > 1.0
        ):
            return _fail("INVALID_PROBABILITY", "Edge probability must be within [0, 1].")
        adjacency[src].append(dst)

    # Iterative three-color DFS cycle check.
    color: dict[str, int] = {}
    for start_id in node_ids:
        if color.get(start_id, 0) != 0:
            continue
        stack: list[tuple[str, int]] = [(start_id, 0)]
        color[start_id] = 1
        while stack:
            current_id, next_idx = stack[-1]
            neighbors = adjacency[current_id]
            if next_idx >= len(neighbors):
                color[current_id] = 2
                stack.pop()
                continue
            next_id = neighbors[next_idx]
            stack[-1] = (current_id, next_idx + 1)
            next_color = color.get(next_id, 0)
            if next_color == 1:
                return _fail("CYCLE_DETECTED", f'Cycle detected involving node "{next_id}".')
            if next_color == 0:
                color[next_id] = 1
                stack.append((next_id, 0))

    return _ok()


def validate_bundle(bundle: CartridgeBundle) -> ValidationResult:
    """Validate bundle metadata, mode, graph structure, files, byte cap, and total line cap.

    Example:
        >>> validate_bundle(starter_bundle)
    """
    bundle_id = bundle["id"]
    bundle_title = bundle["title"]
    if (
        _is_blank_text(bundle_id)
        or _has_control_char(bundle_id)
        or _is_blank_text(bundle_title)
        or _has_control_char(bundle_title)
    ):
        return _fail("INVALID_METADATA", "Bundle id and title are required.")
    if bundle["mode"] not in ALLOWED_LEARNING_MODES:
        return _fail("INVALID_MODE", f'Unsupported learning mode "{bundle["mode"]}".')
    graph_result = validate_graph(bundle["graph"])
    if not graph_result["valid"]:
        return graph_result

    seen_paths: set[str] = set()
    total_bytes = 0
    total_lines = 0
    for entry in bundle["files"]:
        path = entry["path"]
        if path in seen_paths:
            return _fail("DUPLICATE_PATH", f'Duplicate bundle path "{path}".')
        seen_paths.add(path)
        file_outcome = _validate_file_entry_with_metrics(entry)
        if isinstance(file_outcome, _FileEntryError):
            return file_outcome.result
        total_bytes += file_outcome.byte_length
        if total_bytes > MAX_BUNDLE_BYTES:
            return _fail("BUNDLE_TOO_LARGE", f"Bundle exceeds {MAX_BUNDLE_BYTES} bytes.")
        line_count = (
            file_outcome.line_count
            if file_outcome.line_count is not None
            else count_lines(entry["content"])
        )
        total_lines += line_count
        if total_lines > MAX_EXPORT_LINES:
            return _fail("EXPORT_TOO_MANY_LINES", f"Export exceeds {MAX_EXPORT_LINES} total lines.")

    return _ok()


class CartridgeValidator:
    """Concrete cartridge validator conforming to protocols.Validator."""

    def validate_safe_doc_path(self, file_path: str) -> ValidationResult:
        return validate_safe_doc_path(file_path)

    def validate_file_entry(self, entry: BundleFile) -> ValidationResult:
        return validate_file_entry(entry)

    def validate_graph(self, graph: GraphDefinition) -> ValidationResult:
        return validate_graph(graph)

    def validate_bundle(self, bundle: CartridgeBundle) -> ValidationResult:
        return validate_bundle(bundle)
