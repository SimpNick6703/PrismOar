import { describe, expect, it, vi } from "vitest";
import { renderPromptTemplate } from "../../src/worker/prompts.js";
import {
  DEFAULT_TITLE_PROMPT_MD,
  buildFallbackTitle,
  generateThreadTitle,
  sanitizeManualTitle,
  sanitizeTitle,
} from "../../src/worker/titles.js";
import {
  computeCompactionThreshold,
  estimateTokens,
  sanitizeFtsQuery,
  shouldCompactOnPromptSend,
} from "../../src/worker/compaction.js";

describe("prompt rendering", () => {
  it("substitutes only allow-listed variables and XML-escapes values", () => {
    const template =
      "<context>{{active_node_context}} | {{secret_var}} | {{compaction_summary}}</context>";
    const rendered = renderPromptTemplate(
      template,
      {
        active_node_context: '<script>alert("x")</script>',
        secret_var: "LEAKED",
      },
      ["active_node_context", "compaction_summary"],
    );
    expect(rendered).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(rendered).not.toContain("LEAKED");
    expect(rendered).toContain("{{secret_var}}");
  });
});

describe("thread titles", () => {
  it("sanitizes titles to at most 5 words without quotes, punctuation, or emojis", () => {
    expect(sanitizeTitle('"Debug Cloudflare Worker 1102 error limit please."')).toBe(
      "Debug Cloudflare Worker 1102 error",
    );
    expect(sanitizeTitle("Learn SQLite FTS5\u{1F680} now.")).toBe("Learn SQLite FTS5 now");
    expect(buildFallbackTitle("   ")).toBe("New learning thread");
  });

  it("strips regional flags, skin-tone modifiers, keycap sequences, and subdivision tags while preserving plain ASCII", () => {
    expect(sanitizeTitle("Deploy \u{1F1FA}\u{1F1F8} edge worker")).toBe("Deploy edge worker");
    expect(sanitizeTitle("Wave \u{1F44B}\u{1F3FD} team")).toBe("Wave team");
    expect(sanitizeTitle("Step 1\u{FE0F}\u{20E3} and #\u{20E3} done")).toBe("Step and done");
    expect(
      sanitizeTitle("Region \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} check"),
    ).toBe("Region check");
    expect(sanitizeTitle("\u{1F1FA}\u{1F1F8}\u{1F3FD}1\u{FE0F}\u{20E3}")).toBe("");
    expect(buildFallbackTitle("\u{1F1FA}\u{1F1F8}1\u{FE0F}\u{20E3}")).toBe("New learning thread");
    expect(sanitizeTitle("Issue #42 * 100")).toBe("Issue #42 * 100");
  });

  it("sanitizes manual titles up to 80 chars and exports DEFAULT_TITLE_PROMPT_MD with no-emoji rule", () => {
    const longTitle = "Cloudflare Workers D1 SQLite state machine verification across multiple learning threads \u{1F1FA}\u{1F1F8} 1\u{FE0F}\u{20E3}";
    const cleaned = sanitizeManualTitle(longTitle, 80);
    expect(cleaned.length).toBeLessThanOrEqual(80);
    expect(cleaned).not.toContain("\u{1F1FA}");
    expect(cleaned).not.toContain("\u{20E3}");
    expect(sanitizeManualTitle("\u{1F680}\u{1F1FA}\u{1F1F8}")).toBe("");

    expect(DEFAULT_TITLE_PROMPT_MD).toContain("no emojis");
    expect(DEFAULT_TITLE_PROMPT_MD).toContain("{{first_message}}");
  });

  it("uses low reasoning effort and falls back cleanly on upstream failure", async () => {
    const failFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("timeout"));
    const result = await generateThreadTitle(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key", model: "sarvam-105b" },
      "Compare Hyperdrive versus HTTP Postgres sync",
      DEFAULT_TITLE_PROMPT_MD,
      failFetch,
    );
    expect(result.source).toBe("fallback");
    expect(result.title).toBe("Compare Hyperdrive versus HTTP Postgres");
  });
});

describe("compaction helpers", () => {
  it("computes min(90% context, 600K) and triggers only when threshold reached", () => {
    expect(computeCompactionThreshold(128_000)).toBe(115_200);
    expect(computeCompactionThreshold(1_000_000)).toBe(600_000);
    expect(shouldCompactOnPromptSend(115_199, 128_000)).toBe(false);
    expect(shouldCompactOnPromptSend(115_200, 128_000)).toBe(true);
    expect(estimateTokens("12345678")).toBe(2);
  });

  it("sanitizes FTS5 queries so special syntax cannot break MATCH", () => {
    expect(sanitizeFtsQuery('cloudflare "worker" AND (1102 OR cpu*)')).toBe(
      '"cloudflare" "worker" "AND" "1102" "OR" "cpu"',
    );
    expect(sanitizeFtsQuery("!!!")).toBe("");
  });
});
