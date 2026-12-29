from __future__ import annotations

from unittest.mock import patch

import prism_tools.validator as validator
from prism_tools.models import BundleFile, CartridgeBundle
from prism_tools.validator import (
    MAX_DIFF_LINES,
    MAX_FILE_BYTES,
    validate_bundle,
    validate_file_entry,
)


class _CountingStr(str):
    """String subclass that counts UTF-8 encode() invocations without using Any."""

    encode_calls: int

    def __new__(cls, value: str) -> _CountingStr:
        obj = super().__new__(cls, value)
        obj.encode_calls = 0
        return obj

    def encode(self, encoding: str = "utf-8", errors: str = "strict") -> bytes:
        if encoding.lower().replace("_", "-") == "utf-8":
            self.encode_calls += 1
        return super().encode(encoding, errors)


def _make_bundle(files: list[BundleFile]) -> CartridgeBundle:
    return {
        "id": "perf-bundle",
        "title": "Perf Bundle",
        "mode": "diagnose",
        "graph": {
            "nodes": [{"id": "start", "label": "Start", "kind": "symptom"}],
            "edges": [],
        },
        "files": files,
    }


def test_validate_bundle_encodes_each_file_once_and_counts_diff_lines_once() -> None:
    diff_content = _CountingStr("+added line 1\n+added line 2\n-removed line 3\n")
    md_content = _CountingStr("# Title\nBody line 1\nBody line 2\n")
    txt_content = _CountingStr("plain line 1\r\nplain line 2\r\n")

    original_count_lines = validator.count_lines
    counted_inputs: list[str] = []

    def tracking_count_lines(text: str) -> int:
        counted_inputs.append(text)
        return original_count_lines(text)

    bundle = _make_bundle(
        [
            {"path": "patches/change.diff", "content": diff_content},
            {"path": "notes/readme.md", "content": md_content},
            {"path": "logs/out.txt", "content": txt_content},
        ]
    )

    with patch.object(validator, "count_lines", side_effect=tracking_count_lines):
        result = validate_bundle(bundle)

    assert result["valid"] is True
    assert diff_content.encode_calls == 1
    assert md_content.encode_calls == 1
    assert txt_content.encode_calls == 1
    assert counted_inputs == [str(diff_content), str(md_content), str(txt_content)]


def test_validate_file_entry_skips_line_count_for_non_diff() -> None:
    original_count_lines = validator.count_lines
    counted_inputs: list[str] = []

    def tracking_count_lines(text: str) -> int:
        counted_inputs.append(text)
        return original_count_lines(text)

    md_content = _CountingStr("line 1\nline 2\nline 3\n")
    diff_content = _CountingStr("+line 1\n+line 2\n")

    with patch.object(validator, "count_lines", side_effect=tracking_count_lines):
        md_result = validate_file_entry({"path": "notes/guide.md", "content": md_content})
        assert md_result["valid"] is True
        assert md_content.encode_calls == 1
        assert counted_inputs == []

        diff_result = validate_file_entry({"path": "patches/fix.diff", "content": diff_content})
        assert diff_result["valid"] is True
        assert diff_content.encode_calls == 1
        assert counted_inputs == [str(diff_content)]


def test_validate_bundle_returns_bundle_too_large_before_counting_non_diff_lines() -> None:
    original_count_lines = validator.count_lines
    count_calls = 0

    def tracking_count_lines(text: str) -> int:
        nonlocal count_calls
        count_calls += 1
        return original_count_lines(text)

    files: list[BundleFile] = [
        {"path": f"notes/part-{idx}.md", "content": "a" * 260_000} for idx in range(20)
    ]
    files.append(
        {
            "path": "notes/overflow.md",
            "content": ("x" * 48_000) + ("\n" * 2_050),
        }
    )

    with patch.object(validator, "count_lines", side_effect=tracking_count_lines):
        result = validate_bundle(_make_bundle(files))

    assert result["valid"] is False
    assert result.get("code") == "BUNDLE_TOO_LARGE"
    assert count_calls == 20


def test_validate_bundle_error_precedence() -> None:
    # DUPLICATE_PATH wins over FILE_TOO_LARGE.
    dup_result = validate_bundle(
        _make_bundle(
            [
                {"path": "notes/a.md", "content": "ok\n"},
                {"path": "notes/a.md", "content": "x" * (MAX_FILE_BYTES + 1)},
            ]
        )
    )
    assert dup_result["valid"] is False
    assert dup_result.get("code") == "DUPLICATE_PATH"

    # FILE_TOO_LARGE wins over DIFF_TOO_LONG.
    file_too_large_diff = validate_bundle(
        _make_bundle(
            [
                {
                    "path": "patches/huge.diff",
                    "content": ("+" * 1_000 + "\n") * (MAX_DIFF_LINES + 5),
                }
            ]
        )
    )
    assert file_too_large_diff["valid"] is False
    assert file_too_large_diff.get("code") == "FILE_TOO_LARGE"

    # DIFF_TOO_LONG wins over BUNDLE_TOO_LARGE / EXPORT_TOO_MANY_LINES.
    filler_files: list[BundleFile] = [
        {"path": f"notes/f-{idx}.md", "content": "a" * 262_000} for idx in range(20)
    ]
    diff_too_long_result = validate_bundle(
        _make_bundle(
            [
                *filler_files,
                {
                    "path": "patches/long.diff",
                    "content": "\n".join(f"+{i}" for i in range(MAX_DIFF_LINES + 1)),
                },
            ]
        )
    )
    assert diff_too_long_result["valid"] is False
    assert diff_too_long_result.get("code") == "DIFF_TOO_LONG"

    # EXPORT_TOO_MANY_LINES triggers when bytes are valid but total lines exceed max.
    export_lines_result = validate_bundle(
        _make_bundle(
            [
                {
                    "path": "patches/d1.diff",
                    "content": "\n".join(f"+{i}" for i in range(500)),
                },
                {
                    "path": "patches/d2.diff",
                    "content": "\n".join(f"+{i}" for i in range(500)),
                },
                {
                    "path": "notes/body.md",
                    "content": "\n".join(f"line {i}" for i in range(1_001)),
                },
            ]
        )
    )
    assert export_lines_result["valid"] is False
    assert export_lines_result.get("code") == "EXPORT_TOO_MANY_LINES"


def test_empty_strings_crlf_and_multibyte_utf8_parity() -> None:
    original_count_lines = validator.count_lines
    counted_inputs: list[str] = []

    def tracking_count_lines(text: str) -> int:
        counted_inputs.append(text)
        return original_count_lines(text)

    empty_diff = _CountingStr("")
    empty_md = _CountingStr("")
    with patch.object(validator, "count_lines", side_effect=tracking_count_lines):
        empty_result = validate_bundle(
            _make_bundle(
                [
                    {"path": "patches/empty.diff", "content": empty_diff},
                    {"path": "notes/empty.md", "content": empty_md},
                ]
            )
        )
    assert empty_result["valid"] is True
    assert empty_diff.encode_calls == 1
    assert empty_md.encode_calls == 1
    # Each entry counted once (diff during entry check, md during bundle check).
    assert counted_inputs == ["", ""]

    # CRLF line endings: 500 lines valid, 501 lines DIFF_TOO_LONG.
    crlf_500 = "\r\n".join(f"+l{i}" for i in range(500)) + "\r\n"
    assert (
        validate_bundle(_make_bundle([{"path": "patches/ok.diff", "content": crlf_500}]))["valid"]
        is True
    )

    crlf_501 = "\r\n".join(f"+l{i}" for i in range(501)) + "\r\n"
    crlf_501_result = validate_bundle(
        _make_bundle([{"path": "patches/too-long.diff", "content": crlf_501}])
    )
    assert crlf_501_result["valid"] is False
    assert crlf_501_result.get("code") == "DIFF_TOO_LONG"

    # Multi-byte UTF-8: "é" is 2 bytes in UTF-8.
    exact_utf8 = "é" * (MAX_FILE_BYTES // 2)
    assert (
        validate_bundle(_make_bundle([{"path": "notes/utf8-ok.md", "content": exact_utf8}]))[
            "valid"
        ]
        is True
    )

    over_utf8_result = validate_bundle(
        _make_bundle([{"path": "notes/utf8-big.md", "content": exact_utf8 + "é"}])
    )
    assert over_utf8_result["valid"] is False
    assert over_utf8_result.get("code") == "FILE_TOO_LARGE"

    cjk_diff = ("日" * 100) + "\r\n" + ("本" * 100) + "\r\n"
    assert (
        validate_bundle(_make_bundle([{"path": "patches/cjk.diff", "content": cjk_diff}]))["valid"]
        is True
    )
