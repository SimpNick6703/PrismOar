import { describe, expect, it } from "vitest";
import {
  parseAuthProviders,
  parseHealthPayload,
  parseMePayload,
  parseRecentPaths,
} from "../../src/client/app/parsers.js";

describe("app client parsers", () => {
  describe("parseAuthProviders", () => {
    it("parses valid auth providers and rejects malformed entries", () => {
      const providers = [
        { id: "github", displayName: "GitHub", iconKey: "github" },
        { id: "google", displayName: "Google", iconKey: "google" },
      ];
      expect(parseAuthProviders(providers)).toEqual(providers);
      expect(parseAuthProviders("not-an-array")).toBeNull();
      expect(parseAuthProviders([{ id: "github", displayName: "GitHub" }])).toBeNull();
      expect(parseAuthProviders([{ id: 1, displayName: "GitHub", iconKey: "github" }])).toBeNull();
    });
  });

  describe("parseMePayload", () => {
    const baseValid = {
      user: {
        id: "u-1",
        displayName: "Ada",
        avatarUrl: "https://example.com/ada.png",
      },
      actualRole: "admin" as const,
      effectiveRole: "user" as const,
      previewRole: "user" as const,
    };

    it("parses valid payloads with nullable avatarUrl, previewRole, and optional features", () => {
      expect(parseMePayload(baseValid)).toEqual(baseValid);

      expect(
        parseMePayload({
          ...baseValid,
          user: { ...baseValid.user, avatarUrl: null },
          effectiveRole: "admin",
          previewRole: null,
        }),
      ).toEqual({
        user: { id: "u-1", displayName: "Ada", avatarUrl: null },
        actualRole: "admin",
        effectiveRole: "admin",
        previewRole: null,
      });

      expect(parseMePayload({ ...baseValid, features: {} })).toEqual({
        ...baseValid,
        features: {},
      });

      expect(
        parseMePayload({ ...baseValid, features: { userAuditLogEnabled: true } }),
      ).toEqual({
        ...baseValid,
        features: { userAuditLogEnabled: true },
      });
    });

    it("rejects invalid roles, previewRole, avatarUrl, or features types", () => {
      expect(parseMePayload(null)).toBeNull();
      expect(parseMePayload({ ...baseValid, user: null })).toBeNull();
      expect(parseMePayload({ ...baseValid, user: { ...baseValid.user, avatarUrl: 123 } })).toBeNull();
      expect(parseMePayload({ ...baseValid, actualRole: "owner" })).toBeNull();
      expect(parseMePayload({ ...baseValid, effectiveRole: "guest" })).toBeNull();
      expect(parseMePayload({ ...baseValid, previewRole: "admin" })).toBeNull();
      expect(parseMePayload({ ...baseValid, features: "invalid" })).toBeNull();
      expect(
        parseMePayload({ ...baseValid, features: { userAuditLogEnabled: "true" } }),
      ).toBeNull();
    });
  });

  describe("parseRecentPaths", () => {
    it("parses valid recent paths and rejects malformed entries", () => {
      const paths = [
        { id: "t-1", title: "Linear Algebra", mode: "guided_chat", lastActivityAt: 1700000000 },
      ];
      expect(parseRecentPaths(paths)).toEqual(paths);
      expect(parseRecentPaths(null)).toBeNull();
      expect(parseRecentPaths([{ id: "t-1", title: "T", mode: "m", lastActivityAt: "100" }])).toBeNull();
    });
  });

  describe("parseHealthPayload", () => {
    it("parses status ok and rejects everything else", () => {
      expect(parseHealthPayload({ status: "ok" })).toEqual({ status: "ok" });
      expect(parseHealthPayload({ status: "error" })).toBeNull();
      expect(parseHealthPayload({})).toBeNull();
      expect(parseHealthPayload(null)).toBeNull();
    });
  });
});
