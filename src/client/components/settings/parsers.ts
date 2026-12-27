import {
  isNullableNumber,
  isNullableString,
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";

export type DocIntelProvider = "sarvam" | "azure";

export interface CreditsData {
  readonly percentUsed: number;
  readonly dailyLimitInr: number;
  readonly expiresAt: string;
  readonly byokSaved: boolean;
  readonly byokExpiresAt: number | null;
}

export interface PreferencesData {
  readonly moderationOptOut: boolean;
  readonly docIntelProvider: DocIntelProvider;
}

export interface IdentityItem {
  readonly provider: string;
  readonly providerUserId: string;
  readonly createdAt: number;
}

export interface AuditEntry {
  readonly id: string;
  readonly action: string;
  readonly summary: string;
  readonly requestId: string | null;
  readonly createdAt: number;
}

export interface SavedByokData {
  readonly saved: boolean;
  readonly last4: string;
}

export interface DeletedFlagData {
  readonly deleted: boolean;
}

export interface UnlinkedFlagData {
  readonly unlinked: boolean;
}

export const parseDocIntelProvider = parseLiteral<DocIntelProvider>("sarvam", "azure");

export function parseCreditsData(value: unknown): CreditsData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const percentUsed = parseFiniteNumber(rec["percentUsed"]);
  const dailyLimitInr = parseFiniteNumber(rec["dailyLimitInr"]);
  const expiresAt = parseString(rec["expiresAt"]);
  const byokSaved = parseBoolean(rec["byokSaved"]);
  const byokExpiresAt = rec["byokExpiresAt"];
  if (
    percentUsed === null ||
    dailyLimitInr === null ||
    expiresAt === null ||
    byokSaved === null ||
    !isNullableNumber(byokExpiresAt)
  ) {
    return null;
  }
  return { percentUsed, dailyLimitInr, expiresAt, byokSaved, byokExpiresAt };
}

export function parsePreferencesData(value: unknown): PreferencesData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const moderationOptOut = parseBoolean(rec["moderationOptOut"]);
  const docIntelProvider = parseDocIntelProvider(rec["docIntelProvider"]);
  if (moderationOptOut === null || docIntelProvider === null) {
    return null;
  }
  return { moderationOptOut, docIntelProvider };
}

export function parseIdentityItem(value: unknown): IdentityItem | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseString(rec["provider"]);
  const providerUserId = parseString(rec["providerUserId"]);
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (provider === null || providerUserId === null || createdAt === null) {
    return null;
  }
  return { provider, providerUserId, createdAt };
}

export const parseIdentityItems = parseArray(parseIdentityItem);

export function parseAuditEntry(value: unknown): AuditEntry | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const action = parseString(rec["action"]);
  const summary = parseString(rec["summary"]);
  const requestId = rec["requestId"];
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (
    id === null ||
    action === null ||
    summary === null ||
    !isNullableString(requestId) ||
    createdAt === null
  ) {
    return null;
  }
  return { id, action, summary, requestId, createdAt };
}

export const parseAuditEntries = parseArray(parseAuditEntry);

export function parseSavedByok(value: unknown): SavedByokData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const saved = parseBoolean(rec["saved"]);
  const last4 = parseString(rec["last4"]);
  if (saved === null || last4 === null) return null;
  return { saved, last4 };
}

export function parseDeletedFlag(value: unknown): DeletedFlagData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const deleted = parseBoolean(rec["deleted"]);
  if (deleted === null) return null;
  return { deleted };
}

export function parseUnlinkedFlag(value: unknown): UnlinkedFlagData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const unlinked = parseBoolean(rec["unlinked"]);
  if (unlinked === null) return null;
  return { unlinked };
}
