import { describe, expect, it } from "vitest";
import {
  parseAuditEntries,
  parseAuditEntry,
  parseCreditsData,
  parseDeletedFlag,
  parseDocIntelProvider,
  parseIdentityItem,
  parseIdentityItems,
  parsePreferencesData,
  parseSavedByok,
  parseUnlinkedFlag,
} from "../../src/client/components/settings/parsers.js";

describe("settings API parsers", () => {
  it("parseDocIntelProvider accepts sarvam and azure and rejects other values", () => {
    expect(parseDocIntelProvider("sarvam")).toBe("sarvam");
    expect(parseDocIntelProvider("azure")).toBe("azure");
    expect(parseDocIntelProvider("google")).toBeNull();
    expect(parseDocIntelProvider("")).toBeNull();
    expect(parseDocIntelProvider(null)).toBeNull();
    expect(parseDocIntelProvider(123)).toBeNull();
  });

  it("parseCreditsData validates valid payloads and rejects malformed inputs", () => {
    const valid = {
      percentUsed: 42.5,
      dailyLimitInr: 100,
      expiresAt: "2026-12-31T00:00:00.000Z",
      byokSaved: true,
      byokExpiresAt: 1_800_000_000_000,
    };
    expect(parseCreditsData(valid)).toEqual(valid);
    expect(parseCreditsData({ ...valid, byokExpiresAt: null })).toEqual({
      ...valid,
      byokExpiresAt: null,
    });

    expect(parseCreditsData(null)).toBeNull();
    expect(parseCreditsData("invalid")).toBeNull();
    expect(parseCreditsData({ ...valid, percentUsed: Number.NaN })).toBeNull();
    expect(parseCreditsData({ ...valid, dailyLimitInr: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseCreditsData({ ...valid, expiresAt: 12345 })).toBeNull();
    expect(parseCreditsData({ ...valid, byokSaved: "yes" })).toBeNull();
    expect(parseCreditsData({ ...valid, byokExpiresAt: "2026-12-31" })).toBeNull();
    expect(parseCreditsData({ ...valid, byokExpiresAt: Number.NaN })).toBeNull();
  });

  it("parsePreferencesData validates valid payloads and rejects malformed inputs", () => {
    expect(
      parsePreferencesData({ moderationOptOut: true, docIntelProvider: "azure" }),
    ).toEqual({
      moderationOptOut: true,
      docIntelProvider: "azure",
    });
    expect(
      parsePreferencesData({ moderationOptOut: false, docIntelProvider: "sarvam" }),
    ).toEqual({
      moderationOptOut: false,
      docIntelProvider: "sarvam",
    });

    expect(parsePreferencesData(null)).toBeNull();
    expect(parsePreferencesData({ moderationOptOut: "false", docIntelProvider: "sarvam" })).toBeNull();
    expect(parsePreferencesData({ moderationOptOut: false, docIntelProvider: "other" })).toBeNull();
    expect(parsePreferencesData({})).toBeNull();
  });

  it("parseIdentityItem and parseIdentityItems validate valid and malformed inputs", () => {
    const item = {
      provider: "github",
      providerUserId: "gh_12345",
      createdAt: 1_700_000_000_000,
    };
    expect(parseIdentityItem(item)).toEqual(item);
    expect(parseIdentityItems([item])).toEqual([item]);

    expect(parseIdentityItem(null)).toBeNull();
    expect(parseIdentityItem({ ...item, provider: 42 })).toBeNull();
    expect(parseIdentityItem({ ...item, providerUserId: null })).toBeNull();
    expect(parseIdentityItem({ ...item, createdAt: Number.NaN })).toBeNull();
    expect(parseIdentityItems([item, { provider: "discord" }])).toBeNull();
    expect(parseIdentityItems("not-an-array")).toBeNull();
  });

  it("parseAuditEntry and parseAuditEntries validate valid and malformed inputs", () => {
    const entry = {
      id: "aud_1",
      action: "preferences.update",
      summary: "Updated personal workspace preferences.",
      requestId: "req-12345678",
      createdAt: 1_700_000_000_000,
    };
    expect(parseAuditEntry(entry)).toEqual(entry);
    expect(parseAuditEntry({ ...entry, requestId: null })).toEqual({
      ...entry,
      requestId: null,
    });
    expect(parseAuditEntries([entry])).toEqual([entry]);

    expect(parseAuditEntry(null)).toBeNull();
    expect(parseAuditEntry({ ...entry, id: 1 })).toBeNull();
    expect(parseAuditEntry({ ...entry, action: undefined })).toBeNull();
    expect(parseAuditEntry({ ...entry, summary: false })).toBeNull();
    expect(parseAuditEntry({ ...entry, requestId: 999 })).toBeNull();
    expect(parseAuditEntry({ ...entry, createdAt: "1700000000000" })).toBeNull();
    expect(parseAuditEntries([entry, { id: "bad" }])).toBeNull();
    expect(parseAuditEntries({})).toBeNull();
  });

  it("parseSavedByok validates valid payloads and rejects malformed inputs", () => {
    expect(parseSavedByok({ saved: true, last4: "9a8b" })).toEqual({
      saved: true,
      last4: "9a8b",
    });

    expect(parseSavedByok(null)).toBeNull();
    expect(parseSavedByok({ saved: "true", last4: "9a8b" })).toBeNull();
    expect(parseSavedByok({ saved: true, last4: 1234 })).toBeNull();
    expect(parseSavedByok({ saved: true })).toBeNull();
  });

  it("parseDeletedFlag validates valid payloads and rejects malformed inputs", () => {
    expect(parseDeletedFlag({ deleted: true })).toEqual({ deleted: true });
    expect(parseDeletedFlag({ deleted: false })).toEqual({ deleted: false });

    expect(parseDeletedFlag(null)).toBeNull();
    expect(parseDeletedFlag({ deleted: 1 })).toBeNull();
    expect(parseDeletedFlag({})).toBeNull();
  });

  it("parseUnlinkedFlag validates valid payloads and rejects malformed inputs", () => {
    expect(parseUnlinkedFlag({ unlinked: true })).toEqual({ unlinked: true });
    expect(parseUnlinkedFlag({ unlinked: false })).toEqual({ unlinked: false });

    expect(parseUnlinkedFlag(null)).toBeNull();
    expect(parseUnlinkedFlag({ unlinked: "true" })).toBeNull();
    expect(parseUnlinkedFlag({})).toBeNull();
  });
});
