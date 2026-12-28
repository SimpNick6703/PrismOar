import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { validateAndEncodeExportFiles } from "../../src/worker/git-export-guard.js";
import {
  buildInitialCommitReceivePack,
  encodeZlibStored,
  parsePktLineLines,
  pushInitialCommitToArtifacts,
  writeZlibStored,
} from "../../src/worker/git-pack-push.js";

describe("Git Smart HTTP packfile builder and pusher", () => {
  it("produces a strict valid Git packfile v2 readable by real git index-pack and ls-tree", async () => {
    const packed = await buildInitialCommitReceivePack({
      files: [
        { path: "README.md", content: "# PrismOar\n\nSnapshot notes.\n" },
        { path: "notes/topic.md", content: "## Topic\n\nNested file.\n" },
        { path: "learning-map.json", content: '{"nodes":1}\n' },
      ],
      branch: "main",
      message: "PrismOar test snapshot",
      timestampSec: 1_700_000_000,
    });

    const dir = mkdtempSync(join(tmpdir(), "prismoar-pack-"));
    try {
      execFileSync("git", ["init", "--bare", dir]);
      execFileSync("git", ["-C", dir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(packed.packfile),
      });
      const treeOut = execFileSync("git", ["-C", dir, "ls-tree", "-r", "--name-only", packed.commitSha], {
        encoding: "utf8",
      });
      expect(treeOut.trim().split("\n").sort()).toEqual([
        "README.md",
        "learning-map.json",
        "notes/topic.md",
      ]);
      const readme = execFileSync("git", ["-C", dir, "show", `${packed.commitSha}:README.md`], {
        encoding: "utf8",
      });
      expect(readme).toBe("# PrismOar\n\nSnapshot notes.\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds valid multi-level nested Git trees iteratively and enforces defensive depth/directory/collision caps", async () => {
    const packed = await buildInitialCommitReceivePack({
      files: [
        { path: "README.md", content: "root\n" },
        { path: "a/b/c/d/e/f/g/leaf.md", content: "depth 8\n" },
        { path: "a/b/sibling.md", content: "sibling\n" },
      ],
      branch: "main",
      message: "Nested tree test",
      timestampSec: 1_700_000_000,
    });

    const dir = mkdtempSync(join(tmpdir(), "prismoar-pack-nested-"));
    try {
      execFileSync("git", ["init", "--bare", dir]);
      execFileSync("git", ["-C", dir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(packed.packfile),
      });
      const treeOut = execFileSync("git", ["-C", dir, "ls-tree", "-r", "--name-only", packed.commitSha], {
        encoding: "utf8",
      });
      expect(treeOut.trim().split("\n").sort()).toEqual([
        "README.md",
        "a/b/c/d/e/f/g/leaf.md",
        "a/b/sibling.md",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    await expect(
      buildInitialCommitReceivePack({
        files: [{ path: "a/b/c/d/e/f/g/h/too-deep.md", content: "nope" }],
        branch: "main",
        message: "Too deep",
        timestampSec: 1_700_000_000,
      }),
    ).rejects.toThrow(/depth/i);

    const manyDirFiles = Array.from({ length: 11 }, (_, idx) => ({
      path: `g${idx}/d1/d2/note.md`,
      content: `file ${idx}`,
    }));
    await expect(
      buildInitialCommitReceivePack({
        files: manyDirFiles,
        branch: "main",
        message: "Too many dirs",
        timestampSec: 1_700_000_000,
      }),
    ).rejects.toThrow(/directory count/i);

    await expect(
      buildInitialCommitReceivePack({
        files: [
          { path: "notes.md", content: "file" },
          { path: "notes.md/child.md", content: "nested" },
        ],
        branch: "main",
        message: "Collision",
        timestampSec: 1_700_000_000,
      }),
    ).rejects.toThrow(/collides/i);
  });

  it("posts Smart HTTP v1 git-receive-pack with Bearer auth and verifies unpack ok + ref ok", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://git.artifacts.cloudflare.net/default/repo-1.git/git-receive-pack");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer write_tok_123?expires=123");
      expect(headers.get("Content-Type")).toBe("application/x-git-receive-pack-request");
      return new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 });
    });

    const res = await pushInitialCommitToArtifacts(
      {
        remoteUrl: "https://git.artifacts.cloudflare.net/default/repo-1.git",
        writeToken: "write_tok_123?expires=123",
        branch: "main",
        files: [{ path: "README.md", content: "# Hello" }],
        message: "Initial snapshot",
        timestampSec: 1_700_000_000,
      },
      fetchMock,
    );
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);

    const failFetch = vi.fn<typeof fetch>(async () =>
      new Response("000eunpack ok\n0020ng refs/heads/main rejected\n0000", { status: 200 }),
    );
    await expect(
      pushInitialCommitToArtifacts(
        {
          remoteUrl: "https://git.artifacts.cloudflare.net/default/repo-1.git",
          writeToken: "write_tok_123",
          branch: "main",
          files: [{ path: "README.md", content: "# Hello" }],
          message: "Initial snapshot",
          timestampSec: 1_700_000_000,
        },
        failFetch,
      ),
    ).rejects.toThrow(/rejected/i);
  });

  it("deduplicates identical blobs, empty files, and identical subtrees for git index-pack --strict", async () => {
    const packed = await buildInitialCommitReceivePack({
      files: [
        { path: "dup-a.md", content: "identical content\n" },
        { path: "dup-b.md", content: "identical content\n" },
        { path: "empty-a.txt", content: "" },
        { path: "empty-b.txt", content: "" },
        { path: "dir-a/nested/same.md", content: "subtree content\n" },
        { path: "dir-b/nested/same.md", content: "subtree content\n" },
        { path: "deep/x/nested/same.md", content: "subtree content\n" },
      ],
      branch: "main",
      message: "Deduplicated objects",
      timestampSec: 1_700_000_000,
    });

    // Packfile header object count is at bytes 8..11 (big-endian uint32).
    // Unique objects:
    // - 3 unique blobs ("identical content\n", "", "subtree content\n")
    // - 1 shared "nested" tree, 1 shared "dir-a"/"dir-b"/"x" tree, 1 "deep" tree, 1 root tree = 4 trees
    // - 1 commit
    // Total = 8 unique objects (instead of 7 blobs + 6 trees + 1 commit = 14).
    const objectCount = new DataView(
      packed.packfile.buffer,
      packed.packfile.byteOffset + 8,
      4,
    ).getUint32(0, false);
    expect(objectCount).toBe(8);

    const dir = mkdtempSync(join(tmpdir(), "prismoar-pack-dedup-"));
    try {
      execFileSync("git", ["init", "--bare", dir]);
      execFileSync("git", ["-C", dir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(packed.packfile),
      });
      const treeOut = execFileSync("git", ["-C", dir, "ls-tree", "-r", "--name-only", packed.commitSha], {
        encoding: "utf8",
      });
      expect(treeOut.trim().split("\n").sort()).toEqual([
        "deep/x/nested/same.md",
        "dir-a/nested/same.md",
        "dir-b/nested/same.md",
        "dup-a.md",
        "dup-b.md",
        "empty-a.txt",
        "empty-b.txt",
      ]);
      const emptyContent = execFileSync("git", ["-C", dir, "show", `${packed.commitSha}:empty-a.txt`], {
        encoding: "utf8",
      });
      expect(emptyContent).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encodes 0-byte, 65535-byte, 65536-byte, and 20-file exports with valid RFC 1950 stored blocks", async () => {
    const content65535 = "a".repeat(65_535);
    const content65536 = `${"b".repeat(65_535)}Z`;

    const packedBoundary = await buildInitialCommitReceivePack({
      files: [
        { path: "empty.txt", content: "" },
        { path: "exact-block.txt", content: content65535 },
        { path: "two-blocks.txt", content: content65536 },
      ],
      branch: "main",
      message: "Stored block boundaries",
      timestampSec: 1_700_000_000,
    });

    const boundaryDir = mkdtempSync(join(tmpdir(), "prismoar-pack-stored-"));
    try {
      execFileSync("git", ["init", "--bare", boundaryDir]);
      execFileSync("git", ["-C", boundaryDir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(packedBoundary.packfile),
      });
      expect(
        execFileSync("git", ["-C", boundaryDir, "show", `${packedBoundary.commitSha}:empty.txt`], {
          encoding: "utf8",
        }),
      ).toBe("");
      expect(
        execFileSync("git", ["-C", boundaryDir, "show", `${packedBoundary.commitSha}:exact-block.txt`], {
          encoding: "utf8",
        }),
      ).toBe(content65535);
      expect(
        execFileSync("git", ["-C", boundaryDir, "show", `${packedBoundary.commitSha}:two-blocks.txt`], {
          encoding: "utf8",
        }),
      ).toBe(content65536);
    } finally {
      rmSync(boundaryDir, { recursive: true, force: true });
    }

    // Verify 20-file export (near 240 KiB total) produces a valid strict packfile.
    const twentyFiles = Array.from({ length: 20 }, (_, idx) => ({
      path: `notes/file-${String(idx).padStart(2, "0")}.md`,
      content: `# File ${idx}\n${"line content ".repeat(900)}\n`,
    }));
    const packedTwenty = await buildInitialCommitReceivePack({
      files: twentyFiles,
      branch: "main",
      message: "Twenty files export",
      timestampSec: 1_700_000_000,
    });

    const twentyDir = mkdtempSync(join(tmpdir(), "prismoar-pack-twenty-"));
    try {
      execFileSync("git", ["init", "--bare", twentyDir]);
      execFileSync("git", ["-C", twentyDir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(packedTwenty.packfile),
      });
      const filesOut = execFileSync("git", ["-C", twentyDir, "ls-tree", "-r", "--name-only", packedTwenty.commitSha], {
        encoding: "utf8",
      });
      expect(filesOut.trim().split("\n").length).toBe(20);
    } finally {
      rmSync(twentyDir, { recursive: true, force: true });
    }
  });

  it("enforces strict pkt-line parsing and bounds receive-pack response reads", async () => {
    const baseParams = {
      remoteUrl: "https://git.artifacts.cloudflare.net/default/repo-1.git",
      writeToken: "write_tok_123",
      branch: "main",
      files: [{ path: "README.md", content: "# Hello" }],
      message: "Initial snapshot",
      timestampSec: 1_700_000_000,
    };

    // Prefix-mismatched branch ref must NOT be accepted as ok refs/heads/main.
    const mismatchedBranchFetch = vi.fn<typeof fetch>(async () =>
      new Response("000eunpack ok\n001dok refs/heads/main-other\n0000", { status: 200 }),
    );
    await expect(pushInitialCommitToArtifacts(baseParams, mismatchedBranchFetch)).rejects.toThrow(
      /did not confirm branch update/i,
    );

    // Malformed pkt-line length header must be rejected.
    const malformedPktFetch = vi.fn<typeof fetch>(async () =>
      new Response("zzzzunpack ok\nok refs/heads/main\n", { status: 200 }),
    );
    await expect(pushInitialCommitToArtifacts(baseParams, malformedPktFetch)).rejects.toThrow(
      /pkt-line/i,
    );

    // Truncated pkt-line payload must be rejected.
    const truncatedPktFetch = vi.fn<typeof fetch>(async () =>
      new Response("000eunpack ok\n00ffok refs/heads/main\n", { status: 200 }),
    );
    await expect(pushInitialCommitToArtifacts(baseParams, truncatedPktFetch)).rejects.toThrow(
      /pkt-line/i,
    );

    // CRLF line endings in valid pkt-line frames are accepted.
    const crlfFetch = vi.fn<typeof fetch>(async () =>
      new Response("000funpack ok\r\n0018ok refs/heads/main\r\n0000", { status: 200 }),
    );
    const crlfRes = await pushInitialCommitToArtifacts(baseParams, crlfFetch);
    expect(crlfRes.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // Oversized upstream response (> 64 KiB) is aborted and cancels the stream.
    let cancelled = false;
    const oversizedFetch = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(32 * 1024).fill(0x30));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    });
    await expect(pushInitialCommitToArtifacts(baseParams, oversizedFetch)).rejects.toThrow(
      /exceeds/i,
    );
    expect(cancelled).toBe(true);

    // Synthetic response with null body returns empty bytes without calling unbounded arrayBuffer().
    const arrayBufferSpy = vi.fn(async () =>
      new TextEncoder().encode("000eunpack ok\n0017ok refs/heads/main\n0000").buffer,
    );
    const nullBodyResponse = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
      bodyUsed: false,
      arrayBuffer: arrayBufferSpy,
    } as unknown as Response;
    const nullBodyFetch = vi.fn<typeof fetch>(async () => nullBodyResponse);
    await expect(pushInitialCommitToArtifacts(baseParams, nullBodyFetch)).rejects.toThrow(
      /unpack ok/i,
    );
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    // Invalid reserved pkt-line length (< 4 and non-zero) is rejected.
    expect(() => parsePktLineLines(new TextEncoder().encode("0003"))).toThrow(/pkt-line/i);
  });

  it("round-trips RFC 1950 stored blocks through DecompressionStream('deflate') across block boundaries", async () => {
    const emptyEncoded = encodeZlibStored(new Uint8Array(0));
    expect(Array.from(emptyEncoded)).toEqual([
      0x78, 0x01, 0x01, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01,
    ]);

    const testSizes = [0, 1, 65_535, 65_536];
    for (const size of testSizes) {
      const input = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) {
        input[i] = (i * 31 + 7) & 0xff;
      }
      const encoded = encodeZlibStored(input);
      const decompressedStream = new Blob([encoded])
        .stream()
        .pipeThrough(new DecompressionStream("deflate"));
      const roundTripped = new Uint8Array(await new Response(decompressedStream).arrayBuffer());
      expect(roundTripped.byteLength).toBe(input.byteLength);
      expect(roundTripped).toEqual(input);
    }
  });

  it("rejects empty file lists, duplicate paths, unsafe path segments, invalid timestamps, and invalid branch names", async () => {
    await expect(
      buildInitialCommitReceivePack({
        files: [],
        branch: "main",
        message: "Empty",
        timestampSec: 1_700_000_000,
      }),
    ).rejects.toThrow(/at least one file/i);

    await expect(
      buildInitialCommitReceivePack({
        files: [
          { path: "README.md", content: "first" },
          { path: "README.md", content: "second" },
        ],
        branch: "main",
        message: "Duplicate path",
        timestampSec: 1_700_000_000,
      }),
    ).rejects.toThrow(/duplicate/i);

    const invalidPaths = [
      "",
      "/README.md",
      "README.md/",
      "notes//topic.md",
      "notes\\topic.md",
      "./README.md",
      "../README.md",
      "notes/../secret.md",
      ".git/config",
      "nested/.GIT/HEAD",
      "notes/bad\0name.md",
      "notes/bad\nname.md",
    ];
    for (const badPath of invalidPaths) {
      await expect(
        buildInitialCommitReceivePack({
          files: [{ path: badPath, content: "x" }],
          branch: "main",
          message: "Bad path",
          timestampSec: 1_700_000_000,
        }),
        `path=${JSON.stringify(badPath)}`,
      ).rejects.toThrow(/path|segment/i);
    }

    const invalidTimestamps = [1_700_000_000.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const badTs of invalidTimestamps) {
      await expect(
        buildInitialCommitReceivePack({
          files: [{ path: "README.md", content: "x" }],
          branch: "main",
          message: "Bad timestamp",
          timestampSec: badTs,
        }),
        `timestampSec=${String(badTs)}`,
      ).rejects.toThrow(/timestamp/i);
    }

    const invalidBranches = [
      "",
      "main\n0000",
      "bad branch",
      "feature..main",
      "main@{0}",
      "/main",
      "main/",
      "main\x00extra",
      "a//b",
      ".hidden",
      "main.lock",
      "main.",
      "@",
      "feat\\bar",
    ];
    for (const badBranch of invalidBranches) {
      await expect(
        buildInitialCommitReceivePack({
          files: [{ path: "README.md", content: "x" }],
          branch: badBranch,
          message: "Bad branch",
          timestampSec: 1_700_000_000,
        }),
        `branch=${JSON.stringify(badBranch)}`,
      ).rejects.toThrow(/branch/i);
    }

    // Valid nested branch name and integer timestamp 0 pass git index-pack --strict with exact object count (no orphan blobs).
    const valid = await buildInitialCommitReceivePack({
      files: [{ path: "README.md", content: "# Clean\n" }],
      branch: "snapshots/v1",
      message: "Valid branch",
      timestampSec: 0,
    });
    const objCount = new DataView(valid.packfile.buffer, valid.packfile.byteOffset + 8, 4).getUint32(0, false);
    expect(objCount).toBe(3);

    const dir = mkdtempSync(join(tmpdir(), "prismoar-pack-strict-"));
    try {
      execFileSync("git", ["init", "--bare", dir]);
      execFileSync("git", ["-C", dir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(valid.packfile),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces byte-for-byte identical packfile, receivePackBody, and commitSha for string-only and pre-encoded inputs across UTF-8 and stored-block boundaries", async () => {
    const encoder = new TextEncoder();
    const multiByte = "caf\u00e9 \u65e5\u672c\u8a9e \u03c0 \u{1d400}\n";
    const content65535 = "x".repeat(65_535);
    const content65536 = `${"y".repeat(65_535)}Z`;

    const stringFiles = [
      { path: "empty.txt", content: "" },
      { path: "notes/utf8.md", content: multiByte },
      { path: "boundary/exact-65535.txt", content: content65535 },
      { path: "boundary/split-65536.txt", content: content65536 },
    ];
    const preEncodedFiles = stringFiles.map((file) => ({
      ...file,
      contentBytes: encoder.encode(file.content),
    }));

    const fromStrings = await buildInitialCommitReceivePack({
      files: stringFiles,
      branch: "main",
      message: "Parity snapshot",
      timestampSec: 1_700_000_000,
    });
    const fromEncoded = await buildInitialCommitReceivePack({
      files: preEncodedFiles,
      branch: "main",
      message: "Parity snapshot",
      timestampSec: 1_700_000_000,
    });

    expect(fromEncoded.commitSha).toBe(fromStrings.commitSha);
    expect(fromEncoded.packfile).toEqual(fromStrings.packfile);
    expect(fromEncoded.receivePackBody).toEqual(fromStrings.receivePackBody);

    // packfile is a non-zero-offset subarray view over receivePackBody and its SHA-1
    // trailer hashes only the packfile slice (not the leading pkt-line header).
    expect(fromEncoded.packfile.byteOffset).toBeGreaterThan(0);
    expect(fromEncoded.packfile.buffer).toBe(fromEncoded.receivePackBody.buffer);
    const packBodySlice = fromEncoded.packfile.subarray(0, fromEncoded.packfile.byteLength - 20);
    const trailerSlice = fromEncoded.packfile.subarray(fromEncoded.packfile.byteLength - 20);
    const expectedTrailer = new Uint8Array(await crypto.subtle.digest("SHA-1", packBodySlice));
    expect(trailerSlice).toEqual(expectedTrailer);

    // Also verify files coming directly from validateAndEncodeExportFiles.
    const validated = validateAndEncodeExportFiles([
      { path: "empty.txt", content: "" },
      { path: "notes/utf8.md", content: multiByte },
      { path: "boundary/exact-65535.txt", content: content65535 },
    ]);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      throw new Error("Expected validated export files.");
    }
    const fromGuard = await buildInitialCommitReceivePack({
      files: validated.encodedFiles,
      branch: "main",
      message: "Guard parity snapshot",
      timestampSec: 1_700_000_000,
    });
    const fromRawGuard = await buildInitialCommitReceivePack({
      files: [
        { path: "empty.txt", content: "" },
        { path: "notes/utf8.md", content: multiByte },
        { path: "boundary/exact-65535.txt", content: content65535 },
      ],
      branch: "main",
      message: "Guard parity snapshot",
      timestampSec: 1_700_000_000,
    });
    expect(fromGuard.commitSha).toBe(fromRawGuard.commitSha);
    expect(fromGuard.packfile).toEqual(fromRawGuard.packfile);
    expect(fromGuard.receivePackBody).toEqual(fromRawGuard.receivePackBody);

    // Verify writeZlibStored at a non-zero offset matches encodeZlibStored byte-for-byte.
    const sampleBytes = encoder.encode(multiByte);
    const standaloneZlib = encodeZlibStored(sampleBytes);
    const targetBuf = new Uint8Array(new ArrayBuffer(standaloneZlib.byteLength + 11));
    targetBuf.fill(0xaa);
    const endOffset = writeZlibStored(targetBuf, 7, sampleBytes);
    expect(endOffset).toBe(7 + standaloneZlib.byteLength);
    expect(targetBuf.subarray(7, endOffset)).toEqual(standaloneZlib);
    expect(targetBuf[6]).toBe(0xaa);
    expect(targetBuf[endOffset]).toBe(0xaa);

    const dir = mkdtempSync(join(tmpdir(), "prismoar-pack-parity-"));
    try {
      execFileSync("git", ["init", "--bare", dir]);
      execFileSync("git", ["-C", dir, "index-pack", "--strict", "--stdin"], {
        input: Buffer.from(fromEncoded.packfile),
      });
      expect(
        execFileSync("git", ["-C", dir, "show", `${fromEncoded.commitSha}:empty.txt`], {
          encoding: "utf8",
        }),
      ).toBe("");
      expect(
        execFileSync("git", ["-C", dir, "show", `${fromEncoded.commitSha}:notes/utf8.md`], {
          encoding: "utf8",
        }),
      ).toBe(multiByte);
      expect(
        execFileSync("git", ["-C", dir, "show", `${fromEncoded.commitSha}:boundary/exact-65535.txt`], {
          encoding: "utf8",
        }),
      ).toBe(content65535);
      expect(
        execFileSync("git", ["-C", dir, "show", `${fromEncoded.commitSha}:boundary/split-65536.txt`], {
          encoding: "utf8",
        }),
      ).toBe(content65536);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
