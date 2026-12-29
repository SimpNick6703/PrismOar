import { apiFetch } from "../../api.js";
import {
  parseAuditEntries,
  parseCreditsData,
  parseDeletedFlag,
  parseIdentityItems,
  parsePreferencesData,
  parseSavedByok,
  parseUnlinkedFlag,
  type AuditEntry,
  type CreditsData,
  type IdentityItem,
  type PreferencesData,
} from "./parsers.js";

export interface SettingsInitialSetters {
  readonly setCredits: (value: CreditsData) => void;
  readonly setPrefs: (value: PreferencesData) => void;
  readonly setIdentities: (value: readonly IdentityItem[]) => void;
  readonly setAuditLogs: (value: readonly AuditEntry[]) => void;
  readonly setStatusMsg?: ((value: string | null) => void) | undefined;
}

export interface MutationBaseOptions {
  readonly userAuditLogEnabled: boolean;
  readonly setAuditLogs: (value: readonly AuditEntry[]) => void;
  readonly setStatusMsg: (value: string | null) => void;
  readonly signal?: AbortSignal | undefined;
  readonly isCurrent?: (() => boolean) | undefined;
}

export interface SavePrefsOptions extends MutationBaseOptions {
  readonly setPrefs: (value: PreferencesData) => void;
}

export interface SaveByokOptions extends MutationBaseOptions {
  readonly setCredits: (value: CreditsData) => void;
  readonly onSaved?: (() => void) | undefined;
}

export interface DeleteByokOptions extends MutationBaseOptions {
  readonly setCredits: (value: CreditsData) => void;
}

export interface UnlinkIdentityOptions extends MutationBaseOptions {
  readonly setIdentities: (value: readonly IdentityItem[]) => void;
}

/**
 * Returns true when an error represents an intentional fetch abort.
 */
export function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") {
    return true;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return true;
  }
  return false;
}

function buildRequestInit(signal: AbortSignal | undefined, base: RequestInit = {}): RequestInit {
  return signal !== undefined ? { ...base, signal } : base;
}

function applySettledSlice<T>(
  result: PromiseSettledResult<{ readonly ok: boolean; readonly envelope: { readonly data: T | null } | null } | null>,
  setter: (value: T) => void,
  signal: AbortSignal | undefined,
): boolean {
  if (result.status === "rejected") {
    return !(isAbortError(result.reason) || signal?.aborted);
  }
  if (result.value === null) {
    return false;
  }
  if (result.value.ok && result.value.envelope?.data !== null && result.value.envelope?.data !== undefined) {
    setter(result.value.envelope.data);
    return false;
  }
  return true;
}

/**
 * Fetches credits, preferences, identities, and conditional audit logs
 * concurrently using Promise.allSettled so successful slices populate
 * independently even when another endpoint fails.
 */
export async function fetchInitialSettingsData(
  userAuditLogEnabled: boolean,
  setters: SettingsInitialSetters,
  signal?: AbortSignal,
): Promise<void> {
  const init = buildRequestInit(signal);
  const [credRes, prefRes, idRes, logRes] = await Promise.allSettled([
    apiFetch("/api/me/credits", parseCreditsData, init),
    apiFetch("/api/me/preferences", parsePreferencesData, init),
    apiFetch("/api/me/identities", parseIdentityItems, init),
    userAuditLogEnabled
      ? apiFetch("/api/me/audit-logs", parseAuditEntries, init)
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) {
    return;
  }
  const failedCredits = applySettledSlice(credRes, setters.setCredits, signal);
  const failedPrefs = applySettledSlice(prefRes, setters.setPrefs, signal);
  const failedIdentities = applySettledSlice(idRes, setters.setIdentities, signal);
  const failedLogs = applySettledSlice(logRes, setters.setAuditLogs, signal);
  if (failedCredits || failedPrefs || failedIdentities || failedLogs) {
    setters.setStatusMsg?.("Some settings could not be loaded.");
  }
}

/**
 * Refreshes only hosted credits and D1 BYOK status.
 */
export async function refreshCredits(
  setCredits: (value: CreditsData) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await apiFetch("/api/me/credits", parseCreditsData, buildRequestInit(signal));
    if (signal?.aborted) return;
    if (res.ok && res.envelope?.data) setCredits(res.envelope.data);
  } catch (err: unknown) {
    if (isAbortError(err) || signal?.aborted) return;
  }
}

/**
 * Refreshes only connected OAuth identities.
 */
export async function refreshIdentities(
  setIdentities: (value: readonly IdentityItem[]) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await apiFetch("/api/me/identities", parseIdentityItems, buildRequestInit(signal));
    if (signal?.aborted) return;
    if (res.ok && res.envelope?.data) setIdentities(res.envelope.data);
  } catch (err: unknown) {
    if (isAbortError(err) || signal?.aborted) return;
  }
}

/**
 * Refreshes only the personal activity log.
 */
export async function refreshAuditLogs(
  setAuditLogs: (value: readonly AuditEntry[]) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await apiFetch("/api/me/audit-logs", parseAuditEntries, buildRequestInit(signal));
    if (signal?.aborted) return;
    if (res.ok && res.envelope?.data) setAuditLogs(res.envelope.data);
  } catch (err: unknown) {
    if (isAbortError(err) || signal?.aborted) return;
  }
}

/**
 * Persists user preferences, applies the PATCH response directly, and refreshes
 * only personal audit logs when enabled.
 */
export async function savePreferences(
  next: PreferencesData,
  options: SavePrefsOptions,
): Promise<void> {
  try {
    const res = await apiFetch(
      "/api/me/preferences",
      parsePreferencesData,
      buildRequestInit(options.signal, {
        method: "PATCH",
        body: JSON.stringify(next),
      }),
    );
    if (options.signal?.aborted || options.isCurrent?.() === false) return;
    if (res.ok && res.envelope?.data) {
      options.setPrefs(res.envelope.data);
      options.setStatusMsg(`Preferences saved (${res.envelope.requestId.slice(0, 8)}).`);
      if (options.userAuditLogEnabled) {
        await refreshAuditLogs(options.setAuditLogs, options.signal);
      }
    } else {
      options.setStatusMsg(res.envelope?.message ?? "Could not save preferences.");
    }
  } catch (err: unknown) {
    if (isAbortError(err) || options.signal?.aborted || options.isCurrent?.() === false) return;
    options.setStatusMsg("Could not save preferences.");
  }
}

/**
 * Saves an encrypted BYOK key to D1 and refreshes only credits and conditional
 * audit logs in parallel.
 */
export async function saveByokToD1(apiKey: string, options: SaveByokOptions): Promise<void> {
  try {
    const res = await apiFetch(
      "/api/settings/sarvam",
      parseSavedByok,
      buildRequestInit(options.signal, {
        method: "POST",
        body: JSON.stringify({ apiKey, planTier: "payg", maxOutputTokens: 4096 }),
      }),
    );
    if (options.signal?.aborted || options.isCurrent?.() === false) return;
    if (res.ok && res.envelope?.data) {
      options.onSaved?.();
      options.setStatusMsg(`Encrypted key saved (ending ${res.envelope.data.last4}, 15d TTL).`);
      await Promise.all([
        refreshCredits(options.setCredits, options.signal),
        options.userAuditLogEnabled
          ? refreshAuditLogs(options.setAuditLogs, options.signal)
          : Promise.resolve(),
      ]);
    } else {
      options.setStatusMsg(res.envelope?.message ?? "Failed to save encrypted key.");
    }
  } catch (err: unknown) {
    if (isAbortError(err) || options.signal?.aborted || options.isCurrent?.() === false) return;
    options.setStatusMsg("Failed to save encrypted key.");
  }
}

/**
 * Removes a saved D1 BYOK key, verifies deleted === true before reporting
 * success, and refreshes only credits and conditional audit logs in parallel.
 */
export async function deleteSavedByok(options: DeleteByokOptions): Promise<boolean> {
  try {
    const res = await apiFetch(
      "/api/settings/sarvam",
      parseDeletedFlag,
      buildRequestInit(options.signal, { method: "DELETE" }),
    );
    if (options.signal?.aborted || options.isCurrent?.() === false) return false;
    if (res.ok && res.envelope?.data?.deleted === true) {
      options.setStatusMsg("Saved BYOK key removed from D1.");
      await Promise.all([
        refreshCredits(options.setCredits, options.signal),
        options.userAuditLogEnabled
          ? refreshAuditLogs(options.setAuditLogs, options.signal)
          : Promise.resolve(),
      ]);
      return !(options.signal?.aborted || options.isCurrent?.() === false);
    }
    const message = res.ok
      ? "Failed to delete saved BYOK key."
      : (res.envelope?.message ?? "Failed to delete saved BYOK key.");
    options.setStatusMsg(message);
    return false;
  } catch (err: unknown) {
    if (isAbortError(err) || options.signal?.aborted || options.isCurrent?.() === false) {
      return false;
    }
    options.setStatusMsg("Failed to delete saved BYOK key.");
    return false;
  }
}

/**
 * Unlinks an OAuth identity, verifies unlinked === true before reporting
 * success, and refreshes only identities and conditional audit logs in parallel.
 */
export async function unlinkIdentity(
  provider: string,
  options: UnlinkIdentityOptions,
): Promise<boolean> {
  try {
    const res = await apiFetch(
      `/api/me/identities/${encodeURIComponent(provider)}`,
      parseUnlinkedFlag,
      buildRequestInit(options.signal, { method: "DELETE" }),
    );
    if (options.signal?.aborted || options.isCurrent?.() === false) return false;
    if (res.ok && res.envelope?.data?.unlinked === true) {
      options.setStatusMsg(`Unlinked ${provider}.`);
      await Promise.all([
        refreshIdentities(options.setIdentities, options.signal),
        options.userAuditLogEnabled
          ? refreshAuditLogs(options.setAuditLogs, options.signal)
          : Promise.resolve(),
      ]);
      return true;
    }
    const message = res.ok
      ? `Failed to unlink ${provider}.`
      : (res.envelope?.message ?? "Cannot unlink last identity.");
    options.setStatusMsg(message);
    return false;
  } catch (err: unknown) {
    if (isAbortError(err) || options.signal?.aborted || options.isCurrent?.() === false) {
      return false;
    }
    options.setStatusMsg("Cannot unlink last identity.");
    return false;
  }
}
