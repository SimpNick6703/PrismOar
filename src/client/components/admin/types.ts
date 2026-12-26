import {
  isNullableString,
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";

export type AdminTab = "prompts" | "settings" | "secrets" | "otlp" | "audit" | "debug" | "admins";

export interface PromptRow {
  readonly slug: string;
  readonly title: string;
  readonly active_version_id: string | null;
}

export interface PromptVersionRow {
  readonly id: string;
  readonly version_number: number;
  readonly content_md: string;
  readonly status: string;
  readonly created_at: number;
}

export interface SettingRow {
  readonly key: string;
  readonly value_json: string;
  readonly description: string | null;
}

export interface SecretRow {
  readonly key: string;
  readonly last4: string | null;
  readonly protected: boolean;
}

export interface OtlpRow {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly endpointUrl: string;
  readonly authHeaderName: string;
  readonly hasAuth: boolean;
}

export interface AuditRow {
  readonly id: string;
  readonly actorDisplay: string;
  readonly action: string;
  readonly summary: string;
  readonly requestId: string | null;
  readonly createdAt: number;
}

export interface AdminAllowRow {
  readonly provider: string;
  readonly provider_user_id: string;
  readonly note: string | null;
}

export function parsePromptRow(value: unknown): PromptRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const slug = parseString(rec["slug"]);
  const title = parseString(rec["title"]);
  const activeVersionId = rec["active_version_id"];
  if (slug === null || title === null || !isNullableString(activeVersionId)) return null;
  return { slug, title, active_version_id: activeVersionId };
}

export const parsePromptRows = parseArray(parsePromptRow);

function parsePromptVersionRow(value: unknown): PromptVersionRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const versionNumber = parseFiniteNumber(rec["version_number"]);
  const contentMd = parseString(rec["content_md"]);
  const status = parseString(rec["status"]);
  const createdAt = parseFiniteNumber(rec["created_at"]);
  if (
    id === null ||
    versionNumber === null ||
    contentMd === null ||
    status === null ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id,
    version_number: versionNumber,
    content_md: contentMd,
    status,
    created_at: createdAt,
  };
}

const parsePromptVersionRows = parseArray(parsePromptVersionRow);

export function parsePromptDetail(
  value: unknown,
): { readonly prompt: PromptRow; readonly versions: readonly PromptVersionRow[] } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const prompt = parsePromptRow(rec["prompt"]);
  const versions = parsePromptVersionRows(rec["versions"]);
  if (prompt === null || versions === null) return null;
  return { prompt, versions };
}

function parseSettingRow(value: unknown): SettingRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const key = parseString(rec["key"]);
  const valueJson = parseString(rec["value_json"]);
  const description = rec["description"];
  if (key === null || valueJson === null || !isNullableString(description)) return null;
  return { key, value_json: valueJson, description };
}

export const parseSettingRows = parseArray(parseSettingRow);

function parseSecretRow(value: unknown): SecretRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const key = parseString(rec["key"]);
  const last4 = rec["last4"];
  const isProtected = parseBoolean(rec["protected"]);
  if (key === null || !isNullableString(last4) || isProtected === null) return null;
  return { key, last4, protected: isProtected };
}

export const parseSecretRows = parseArray(parseSecretRow);

export function parseOtlpRow(value: unknown): OtlpRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const name = parseString(rec["name"]);
  const enabled = parseBoolean(rec["enabled"]);
  const endpointUrl = parseString(rec["endpointUrl"]);
  const authHeaderName = parseString(rec["authHeaderName"]);
  const hasAuth = parseBoolean(rec["hasAuth"]);
  if (
    id === null ||
    name === null ||
    enabled === null ||
    endpointUrl === null ||
    authHeaderName === null ||
    hasAuth === null
  ) {
    return null;
  }
  return { id, name, enabled, endpointUrl, authHeaderName, hasAuth };
}

export const parseOtlpRows = parseArray(parseOtlpRow);

function parseAuditRow(value: unknown): AuditRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const actorDisplay = parseString(rec["actorDisplay"]);
  const action = parseString(rec["action"]);
  const summary = parseString(rec["summary"]);
  const requestId = rec["requestId"];
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (
    id === null ||
    actorDisplay === null ||
    action === null ||
    summary === null ||
    !isNullableString(requestId) ||
    createdAt === null
  ) {
    return null;
  }
  return { id, actorDisplay, action, summary, requestId, createdAt };
}

export const parseAuditRows = parseArray(parseAuditRow);

function parseAdminAllowRow(value: unknown): AdminAllowRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseString(rec["provider"]);
  const providerUserId = parseString(rec["provider_user_id"]);
  const note = rec["note"];
  if (provider === null || providerUserId === null || !isNullableString(note)) return null;
  return { provider, provider_user_id: providerUserId, note };
}

export const parseAdminAllowRows = parseArray(parseAdminAllowRow);

export function parseVersionNumberResult(
  value: unknown,
): { readonly versionNumber: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const versionNumber = parseFiniteNumber(rec["versionNumber"]);
  if (versionNumber === null) return null;
  return { versionNumber };
}

export function parseUpdatedResult(value: unknown): { readonly updated: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const updated = parseBoolean(rec["updated"]);
  if (updated === null) return null;
  return { updated };
}

export function parseLast4Result(value: unknown): { readonly last4: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const last4 = parseString(rec["last4"]);
  if (last4 === null) return null;
  return { last4 };
}

export function parseOtlpTestResult(
  value: unknown,
): { readonly ok: boolean; readonly error?: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ok = parseBoolean(rec["ok"]);
  if (ok === null) return null;
  const rawError = rec["error"];
  if (rawError === undefined) {
    return { ok };
  }
  const error = parseString(rawError);
  if (error === null) return null;
  return { ok, error };
}

export function parseAddedResult(value: unknown): { readonly added: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const added = parseBoolean(rec["added"]);
  if (added === null) return null;
  return { added };
}

export function parseRemovedResult(value: unknown): { readonly removed: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const removed = parseBoolean(rec["removed"]);
  if (removed === null) return null;
  return { removed };
}
