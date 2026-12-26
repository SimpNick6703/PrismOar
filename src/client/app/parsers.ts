import {
  isNullableString,
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../../shared/runtime-guards.js";
import type { AuthProviderInfo } from "../components/AuthPopover.js";
import type { RecentPathSummary } from "../components/BlueprintLanding.js";

export interface HealthState {
  readonly status: "idle" | "loading" | "ok" | "error";
  readonly requestId: string | null;
  readonly checkedAt: string | null;
}

export interface MePayload {
  readonly user: {
    readonly id: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  };
  readonly actualRole: "admin" | "user";
  readonly effectiveRole: "admin" | "user";
  readonly previewRole: "user" | null;
  readonly features?: {
    readonly userAuditLogEnabled?: boolean;
  };
}

const parseRole = parseLiteral<"admin" | "user">("admin", "user");

function parseAuthProviderInfo(value: unknown): AuthProviderInfo | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const displayName = parseString(rec["displayName"]);
  const iconKey = parseString(rec["iconKey"]);
  if (id === null || displayName === null || iconKey === null) {
    return null;
  }
  return { id, displayName, iconKey };
}

export const parseAuthProviders = parseArray(parseAuthProviderInfo);

export function parseMePayload(value: unknown): MePayload | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const userRec = parseRecord(rec["user"]);
  if (userRec === null) return null;
  const id = parseString(userRec["id"]);
  const displayName = parseString(userRec["displayName"]);
  const avatarUrl = userRec["avatarUrl"];
  const actualRole = parseRole(rec["actualRole"]);
  const effectiveRole = parseRole(rec["effectiveRole"]);
  const rawPreviewRole = rec["previewRole"];
  if (
    id === null ||
    displayName === null ||
    !isNullableString(avatarUrl) ||
    actualRole === null ||
    effectiveRole === null ||
    (rawPreviewRole !== null && rawPreviewRole !== "user")
  ) {
    return null;
  }
  const base: MePayload = {
    user: { id, displayName, avatarUrl },
    actualRole,
    effectiveRole,
    previewRole: rawPreviewRole,
  };
  const rawFeatures = rec["features"];
  if (rawFeatures === undefined) {
    return base;
  }
  const featuresRec = parseRecord(rawFeatures);
  if (featuresRec === null) {
    return null;
  }
  const rawAuditEnabled = featuresRec["userAuditLogEnabled"];
  if (rawAuditEnabled === undefined) {
    return { ...base, features: {} };
  }
  const userAuditLogEnabled = parseBoolean(rawAuditEnabled);
  if (userAuditLogEnabled === null) {
    return null;
  }
  return { ...base, features: { userAuditLogEnabled } };
}

function parseRecentPathSummary(value: unknown): RecentPathSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const mode = parseString(rec["mode"]);
  const lastActivityAt = parseFiniteNumber(rec["lastActivityAt"]);
  if (id === null || title === null || mode === null || lastActivityAt === null) {
    return null;
  }
  return { id, title, mode, lastActivityAt };
}

export const parseRecentPaths = parseArray(parseRecentPathSummary);

export function parseHealthPayload(value: unknown): { readonly status: "ok" } | null {
  const rec = parseRecord(value);
  if (rec === null || rec["status"] !== "ok") {
    return null;
  }
  return { status: "ok" };
}
