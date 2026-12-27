import { describe, expect, it } from "vitest";
import {
  parseAddedResult,
  parseAdminAllowRows,
  parseAuditRows,
  parseLast4Result,
  parseOtlpRow,
  parseOtlpRows,
  parseOtlpTestResult,
  parsePromptDetail,
  parsePromptRow,
  parsePromptRows,
  parseRemovedResult,
  parseSecretRows,
  parseSettingRows,
  parseUpdatedResult,
  parseVersionNumberResult,
} from "../../src/client/components/admin/types.js";

describe("admin client parsers", () => {
  describe("parsePromptRow, parsePromptRows, and parsePromptDetail", () => {
    it("parses valid prompt rows with string or null active_version_id", () => {
      const p1 = { slug: "tutor", title: "Tutor Prompt", active_version_id: "v-1" };
      const p2 = { slug: "title", title: "Title Prompt", active_version_id: null };
      expect(parsePromptRow(p1)).toEqual(p1);
      expect(parsePromptRow(p2)).toEqual(p2);
      expect(parsePromptRows([p1, p2])).toEqual([p1, p2]);
    });

    it("rejects malformed prompt rows and non-arrays", () => {
      expect(parsePromptRow(null)).toBeNull();
      expect(parsePromptRow({ slug: "tutor", title: "Tutor", active_version_id: 123 })).toBeNull();
      expect(parsePromptRow({ slug: "tutor", title: "Tutor" })).toBeNull();
      expect(parsePromptRows("not-an-array")).toBeNull();
      expect(parsePromptRows([{ slug: "tutor" }])).toBeNull();
    });

    it("parses valid prompt detail and rejects invalid versions", () => {
      const detail = {
        prompt: { slug: "tutor", title: "Tutor", active_version_id: "v-1" },
        versions: [
          {
            id: "v-1",
            version_number: 1,
            content_md: "Be concise.",
            status: "active",
            created_at: 1700000000,
          },
        ],
      };
      expect(parsePromptDetail(detail)).toEqual(detail);
      expect(parsePromptDetail(null)).toBeNull();
      expect(parsePromptDetail({ prompt: detail.prompt, versions: "bad" })).toBeNull();
      expect(
        parsePromptDetail({
          prompt: detail.prompt,
          versions: [{ id: "v-1", version_number: "1", content_md: "x", status: "active", created_at: 1 }],
        }),
      ).toBeNull();
    });
  });

  describe("parseSettingRows", () => {
    it("parses valid setting rows and rejects invalid shapes", () => {
      const rows = [
        { key: "k1", value_json: "true", description: "Feature flag" },
        { key: "k2", value_json: "100", description: null },
      ];
      expect(parseSettingRows(rows)).toEqual(rows);
      expect(parseSettingRows("not-an-array")).toBeNull();
      expect(parseSettingRows([{ key: "k1", value_json: "true", description: 42 }])).toBeNull();
      expect(parseSettingRows([{ key: "k1", value_json: 123, description: null }])).toBeNull();
    });
  });

  describe("parseSecretRows", () => {
    it("parses valid secret rows and rejects invalid shapes", () => {
      const rows = [
        { key: "OPENROUTER_API_KEY", last4: "1234", protected: true },
        { key: "SARVAM_API_KEY", last4: null, protected: false },
      ];
      expect(parseSecretRows(rows)).toEqual(rows);
      expect(parseSecretRows(null)).toBeNull();
      expect(parseSecretRows([{ key: "K", last4: 1234, protected: true }])).toBeNull();
      expect(parseSecretRows([{ key: "K", last4: null, protected: "yes" }])).toBeNull();
    });
  });

  describe("parseOtlpRow and parseOtlpRows", () => {
    it("parses valid OTLP rows and rejects missing/wrong fields", () => {
      const row = {
        id: "otlp-1",
        name: "Primary Collector",
        enabled: true,
        endpointUrl: "https://otel.example.com/v1/traces",
        authHeaderName: "Authorization",
        hasAuth: true,
      };
      expect(parseOtlpRow(row)).toEqual(row);
      expect(parseOtlpRows([row])).toEqual([row]);
      expect(parseOtlpRow(null)).toBeNull();
      expect(parseOtlpRow({ ...row, enabled: "true" })).toBeNull();
      expect(parseOtlpRow({ ...row, hasAuth: 1 })).toBeNull();
      expect(parseOtlpRows("bad")).toBeNull();
    });
  });

  describe("parseAuditRows", () => {
    it("parses valid audit rows with nullable requestId", () => {
      const rows = [
        {
          id: "a-1",
          actorDisplay: "Admin",
          action: "secret.set",
          summary: "Updated secret",
          requestId: "req-1",
          createdAt: 1700000000,
        },
        {
          id: "a-2",
          actorDisplay: "Admin",
          action: "setting.set",
          summary: "Updated setting",
          requestId: null,
          createdAt: 1700000001,
        },
      ];
      expect(parseAuditRows(rows)).toEqual(rows);
      expect(parseAuditRows("bad")).toBeNull();
      expect(parseAuditRows([{ ...rows[0], requestId: 99 }])).toBeNull();
      expect(parseAuditRows([{ ...rows[0], createdAt: Number.NaN }])).toBeNull();
    });
  });

  describe("parseAdminAllowRows", () => {
    it("parses valid allowlist rows and rejects invalid shapes", () => {
      const rows = [
        { provider: "github", provider_user_id: "12345", note: "Owner" },
        { provider: "google", provider_user_id: "67890", note: null },
      ];
      expect(parseAdminAllowRows(rows)).toEqual(rows);
      expect(parseAdminAllowRows(null)).toBeNull();
      expect(parseAdminAllowRows([{ provider: "github", provider_user_id: 12345, note: null }])).toBeNull();
      expect(parseAdminAllowRows([{ provider: "github", provider_user_id: "1", note: false }])).toBeNull();
    });
  });

  describe("admin action result parsers", () => {
    it("parses versionNumber, updated, last4, otlpTest, added, and removed results", () => {
      expect(parseVersionNumberResult({ versionNumber: 3 })).toEqual({ versionNumber: 3 });
      expect(parseVersionNumberResult({ versionNumber: "3" })).toBeNull();
      expect(parseVersionNumberResult(null)).toBeNull();

      expect(parseUpdatedResult({ updated: true })).toEqual({ updated: true });
      expect(parseUpdatedResult({ updated: 1 })).toBeNull();

      expect(parseLast4Result({ last4: "abcd" })).toEqual({ last4: "abcd" });
      expect(parseLast4Result({ last4: null })).toBeNull();

      expect(parseOtlpTestResult({ ok: true })).toEqual({ ok: true });
      expect(parseOtlpTestResult({ ok: false, error: "HTTP 502" })).toEqual({
        ok: false,
        error: "HTTP 502",
      });
      expect(parseOtlpTestResult({ ok: false, error: 502 })).toBeNull();
      expect(parseOtlpTestResult({ ok: "true" })).toBeNull();

      expect(parseAddedResult({ added: true })).toEqual({ added: true });
      expect(parseAddedResult({ added: "yes" })).toBeNull();

      expect(parseRemovedResult({ removed: false })).toEqual({ removed: false });
      expect(parseRemovedResult({})).toBeNull();
    });
  });
});
