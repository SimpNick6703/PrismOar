import { describe, expect, it, vi } from "vitest";
import { runCompactionIfNeeded, searchTranscriptFts } from "../../src/worker/compaction.js";
import { createSqliteD1, seedUserSession } from "./helpers/sqlite-d1.js";

describe("conversation compaction and FTS5 transcript search", () => {
  it("indexes messages via SQLite FTS5 triggers and returns BM25-ranked hits for sanitized queries", async () => {
    const db = createSqliteD1();
    try {
      const now = 1_700_000_000_000;
      const session = await seedUserSession(db, { nowMs: now });

      await db.batch([
        db
          .prepare(
            `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
             VALUES ('thr_fts', ?1, 'FTS Test', 'manual', 'diagnose', ?2, ?3, ?2)`,
          )
          .bind(session.userId, now, now + 86_400_000),
        db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
             VALUES ('m1', 'thr_fts', 'user', 'Investigating Cloudflare Worker CPU 1102 limit', 12, ?1)`,
          )
          .bind(now + 1),
        db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
             VALUES ('m2', 'thr_fts', 'assistant', 'Reduce subrequests and bound D1 queries with LIMIT', 12, ?1)`,
          )
          .bind(now + 2),
      ]);

      const hits = await searchTranscriptFts(db, "thr_fts", 'worker "1102" cpu*', 10);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.messageId).toBe("m1");
      expect(hits[0]?.snippet).toContain("1102");

      // Operator tokens like OR are quoted literally so they cannot bypass MATCH semantics.
      const literalOperatorHits = await searchTranscriptFts(
        db,
        "thr_fts",
        'worker "1102" OR cpu*',
        10,
      );
      expect(literalOperatorHits).toHaveLength(0);

      // Punctuation-only query returns empty array safely.
      expect(await searchTranscriptFts(db, "thr_fts", "!!! ???", 10)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("runs compaction when threshold is reached and persists compaction record and message links", async () => {
    const db = createSqliteD1();
    try {
      const now = 1_700_000_000_000;
      const session = await seedUserSession(db, { nowMs: now });

      await db
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_cmp', ?1, 'Compaction Thread', 'manual', 'guided_chat', ?2, ?3, ?2)`,
        )
        .bind(session.userId, now, now + 86_400_000)
        .run();

      for (let i = 1; i <= 5; i += 1) {
        await db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
             VALUES (?1, 'thr_cmp', ?2, ?3, 300, ?4)`,
          )
          .bind(`msg_${i}`, i % 2 === 1 ? "user" : "assistant", `Message content ${i}`, now + i)
          .run();
      }

      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Summary of resolved decisions." } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      // Below threshold (context 10_000 -> threshold 9_000, total tokens 1_500): skips compaction.
      const skipped = await runCompactionIfNeeded(
        db,
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
        "sarvam-105b",
        10_000,
        "thr_cmp",
        "Summarize:\n{{transcript_chunk}}",
        now + 100,
        fetchMock,
      );
      expect(skipped.compacted).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      // At/above threshold (context 1_500 -> threshold 1_350, total tokens 1_500): compacts oldest 70% (3 msgs).
      const result = await runCompactionIfNeeded(
        db,
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
        "sarvam-105b",
        1_500,
        "thr_cmp",
        "Summarize:\n{{transcript_chunk}}",
        now + 200,
        fetchMock,
      );
      expect(result.compacted).toBe(true);
      expect(result.coveredMessageCount).toBe(3);
      expect(result.summaryMarkdown).toBe("Summary of resolved decisions.");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const threadRow = await db
        .prepare(`SELECT active_compaction_id FROM threads WHERE id = 'thr_cmp'`)
        .first<{ active_compaction_id: string | null }>();
      expect(threadRow?.active_compaction_id).toBe(result.compactionId);

      const compactedCount = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = 'thr_cmp' AND compaction_id = ?1`)
        .bind(result.compactionId)
        .first<{ cnt: number }>();
      expect(compactedCount?.cnt).toBe(3);
    } finally {
      db.close();
    }
  });
});
