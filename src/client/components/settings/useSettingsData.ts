import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { apiFetch, getSessionByokKey, setSessionByokKey } from "../../api.js";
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
}

export interface MutationBaseOptions {
  readonly userAuditLogEnabled: boolean;
  readonly setAuditLogs: (value: readonly AuditEntry[]) => void;
  readonly setStatusMsg: (value: string | null) => void;
  readonly signal?: AbortSignal | undefined;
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

export interface UseSettingsDataResult {
  readonly credits: CreditsData | null;
  readonly prefs: PreferencesData;
  readonly identities: readonly IdentityItem[];
  readonly auditLogs: readonly AuditEntry[];
  readonly byokInput: string;
  readonly setByokInput: (value: string) => void;
  readonly sessionByokActive: boolean;
  readonly saveToD1: boolean;
  readonly setSaveToD1: (value: boolean) => void;
  readonly statusMsg: string | null;
  readonly setStatusMsg: (value: string | null) => void;
  readonly handleSavePrefs: (next: PreferencesData) => Promise<void>;
  readonly handleSaveByok: (e: FormEvent) => Promise<void>;
  readonly handleDeleteSavedByok: () => Promise<void>;
  readonly handleUnlink: (provider: string) => Promise<boolean>;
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

/**
 * Fetches credits, preferences, identities, and conditional audit logs
 * concurrently in a single Promise.all round-trip.
 */
export async function fetchInitialSettingsData(
  userAuditLogEnabled: boolean,
  setters: SettingsInitialSetters,
  signal?: AbortSignal,
): Promise<void> {
  const init = buildRequestInit(signal);
  try {
    const [credRes, prefRes, idRes, logRes] = await Promise.all([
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
    if (credRes.ok && credRes.envelope?.data) setters.setCredits(credRes.envelope.data);
    if (prefRes.ok && prefRes.envelope?.data) setters.setPrefs(prefRes.envelope.data);
    if (idRes.ok && idRes.envelope?.data) setters.setIdentities(idRes.envelope.data);
    if (logRes !== null && logRes.ok && logRes.envelope?.data) {
      setters.setAuditLogs(logRes.envelope.data);
    }
  } catch (err: unknown) {
    if (isAbortError(err) || signal?.aborted) {
      return;
    }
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
    if (options.signal?.aborted) return;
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
    if (isAbortError(err) || options.signal?.aborted) return;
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
    if (options.signal?.aborted) return;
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
    if (isAbortError(err) || options.signal?.aborted) return;
    options.setStatusMsg("Failed to save encrypted key.");
  }
}

/**
 * Removes a saved D1 BYOK key, surfaces explicit error status on failure, and
 * refreshes only credits and conditional audit logs in parallel on success.
 */
export async function deleteSavedByok(options: DeleteByokOptions): Promise<void> {
  try {
    const res = await apiFetch(
      "/api/settings/sarvam",
      parseDeletedFlag,
      buildRequestInit(options.signal, { method: "DELETE" }),
    );
    if (options.signal?.aborted) return;
    if (res.ok) {
      options.setStatusMsg("Saved BYOK key removed from D1.");
      await Promise.all([
        refreshCredits(options.setCredits, options.signal),
        options.userAuditLogEnabled
          ? refreshAuditLogs(options.setAuditLogs, options.signal)
          : Promise.resolve(),
      ]);
    } else {
      options.setStatusMsg(res.envelope?.message ?? "Failed to delete saved BYOK key.");
    }
  } catch (err: unknown) {
    if (isAbortError(err) || options.signal?.aborted) return;
    options.setStatusMsg("Failed to delete saved BYOK key.");
  }
}

/**
 * Unlinks an OAuth identity and refreshes only identities and conditional audit
 * logs in parallel on success.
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
    if (options.signal?.aborted) return false;
    if (res.ok) {
      options.setStatusMsg(`Unlinked ${provider}.`);
      await Promise.all([
        refreshIdentities(options.setIdentities, options.signal),
        options.userAuditLogEnabled
          ? refreshAuditLogs(options.setAuditLogs, options.signal)
          : Promise.resolve(),
      ]);
      return true;
    }
    options.setStatusMsg(res.envelope?.message ?? "Cannot unlink last identity.");
    return false;
  } catch (err: unknown) {
    if (isAbortError(err) || options.signal?.aborted) return false;
    options.setStatusMsg("Cannot unlink last identity.");
    return false;
  }
}

/**
 * Manages settings data loading, unmount AbortController cleanup, and scoped
 * post-mutation refreshes for SettingsView.
 */
export function useSettingsData(userAuditLogEnabled: boolean): UseSettingsDataResult {
  const [credits, setCredits] = useState<CreditsData | null>(null);
  const [prefs, setPrefs] = useState<PreferencesData>({
    moderationOptOut: false,
    docIntelProvider: "sarvam",
  });
  const [identities, setIdentities] = useState<readonly IdentityItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<readonly AuditEntry[]>([]);
  const [byokInput, setByokInput] = useState<string>(() => getSessionByokKey());
  const [sessionByokActive, setSessionByokActive] = useState<boolean>(
    () => getSessionByokKey().length > 0,
  );
  const [saveToD1, setSaveToD1] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const mountAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const mountController = new AbortController();
    mountAbortRef.current = mountController;
    return () => {
      mountController.abort();
      mountAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchInitialSettingsData(
      userAuditLogEnabled,
      { setCredits, setPrefs, setIdentities, setAuditLogs },
      controller.signal,
    );
    return () => {
      controller.abort();
    };
  }, [userAuditLogEnabled]);

  const handleSavePrefs = useCallback(
    async (next: PreferencesData): Promise<void> => {
      await savePreferences(next, {
        userAuditLogEnabled,
        setPrefs,
        setAuditLogs,
        setStatusMsg,
        signal: mountAbortRef.current?.signal,
      });
    },
    [userAuditLogEnabled],
  );

  const handleSaveByok = useCallback(
    async (e: FormEvent): Promise<void> => {
      e.preventDefault();
      const trimmed = byokInput.trim();
      if (!saveToD1) {
        setSessionByokKey(trimmed);
        setSessionByokActive(trimmed.length > 0);
        setStatusMsg(
          trimmed.length > 0
            ? "Key stored in this tab's session only (clears when tab closes)."
            : "Session key cleared.",
        );
        return;
      }
      if (trimmed.length < 8) {
        setStatusMsg("Enter a valid API key before saving to D1.");
        return;
      }
      await saveByokToD1(trimmed, {
        userAuditLogEnabled,
        setCredits,
        setAuditLogs,
        setStatusMsg,
        onSaved: () => {
          setSessionByokKey("");
          setSessionByokActive(false);
          setByokInput("");
        },
        signal: mountAbortRef.current?.signal,
      });
    },
    [byokInput, saveToD1, userAuditLogEnabled],
  );

  const handleDeleteSavedByok = useCallback(async (): Promise<void> => {
    await deleteSavedByok({
      userAuditLogEnabled,
      setCredits,
      setAuditLogs,
      setStatusMsg,
      signal: mountAbortRef.current?.signal,
    });
  }, [userAuditLogEnabled]);

  const handleUnlink = useCallback(
    async (provider: string): Promise<boolean> => {
      return unlinkIdentity(provider, {
        userAuditLogEnabled,
        setIdentities,
        setAuditLogs,
        setStatusMsg,
        signal: mountAbortRef.current?.signal,
      });
    },
    [userAuditLogEnabled],
  );

  return {
    credits,
    prefs,
    identities,
    auditLogs,
    byokInput,
    setByokInput,
    sessionByokActive,
    saveToD1,
    setSaveToD1,
    statusMsg,
    setStatusMsg,
    handleSavePrefs,
    handleSaveByok,
    handleDeleteSavedByok,
    handleUnlink,
  };
}
