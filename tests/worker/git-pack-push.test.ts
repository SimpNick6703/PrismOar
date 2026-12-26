import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildInitialCommitReceivePack,
  pushInitialCommitToArtifacts,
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
      new Response("000eunpack ok\n0022ng refs/heads/main rejected\n0000", { status: 200 }),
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
});
