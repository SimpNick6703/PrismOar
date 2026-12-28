import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { getSessionByokKey, setSessionByokKey } from "../../api.js";
import type {
  AuditEntry,
  CreditsData,
  IdentityItem,
  PreferencesData,
} from "./parsers.js";
import {
  deleteSavedByok,
  fetchInitialSettingsData,
  refreshAuditLogs,
  saveByokToD1,
  savePreferences,
  unlinkIdentity,
} from "./settings-api.js";

export * from "./settings-api.js";

const DEFAULT_PREFS: PreferencesData = {
  moderationOptOut: false,
  docIntelProvider: "sarvam",
};

export type SettingsSlice = "credits" | "prefs" | "identities" | "auditLogs";

export interface SettingsControllerSinks {
  readonly setCredits: (value: CreditsData) => void;
  readonly setPrefs: (value: PreferencesData) => void;
  readonly setIdentities: (value: readonly IdentityItem[]) => void;
  readonly setAuditLogs: (value: readonly AuditEntry[]) => void;
  readonly setByokInput: (value: string) => void;
  readonly setSessionByokActive: (value: boolean) => void;
  readonly setStatusMsg: (value: string | null) => void;
  readonly setIsSavingPrefs: (value: boolean) => void;
  readonly setIsSavingByok: (value: boolean) => void;
  readonly setIsDeletingByok: (value: boolean) => void;
  readonly setUnlinkingProvider: (value: string | null) => void;
}

export interface SettingsController {
  readonly mount: () => Promise<void>;
  readonly syncAuditLogEnabled: (enabled: boolean) => Promise<void>;
  readonly dispose: () => void;
  readonly savePrefs: (patch: Partial<PreferencesData>) => Promise<void>;
  readonly saveByok: (rawInput: string, saveToD1: boolean) => Promise<void>;
  readonly deleteSavedByok: () => Promise<void>;
  readonly unlink: (provider: string) => Promise<boolean>;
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
  readonly isSavingPrefs: boolean;
  readonly isSavingByok: boolean;
  readonly isDeletingByok: boolean;
  readonly unlinkingProvider: string | null;
  readonly handleSavePrefs: (patch: Partial<PreferencesData>) => Promise<void>;
  readonly handleSaveByok: (e: FormEvent) => Promise<void>;
  readonly handleDeleteSavedByok: () => Promise<void>;
  readonly handleUnlink: (provider: string) => Promise<boolean>;
}

/**
 * Pure, DOM-free controller backing useSettingsData with per-slice monotonic
 * sequence guards, latest-state preference merging, pending flags, and
 * AbortController lifecycles.
 */
export function createSettingsController(
  initialAuditLogEnabled: boolean,
  sinks: SettingsControllerSinks,
): SettingsController {
  const sequences: Record<SettingsSlice, number> = {
    credits: 0,
    prefs: 0,
    identities: 0,
    auditLogs: 0,
  };

  let userAuditLogEnabled = initialAuditLogEnabled;
  let committedPrefs: PreferencesData = DEFAULT_PREFS;
  let latestPrefs: PreferencesData = DEFAULT_PREFS;
  let mountController: AbortController | null = null;
  let initialLoadController: AbortController | null = null;
  let auditLoadController: AbortController | null = null;
  const pending = { prefs: 0, saveByok: 0, deleteByok: 0 };
  let activeUnlinkProvider: string | null = null;

  const nextSeq = (slice: SettingsSlice): number => {
    sequences[slice] += 1;
    return sequences[slice];
  };
  const isCurrent = (slice: SettingsSlice, seq: number): boolean => sequences[slice] === seq;
  const guarded = <T>(slice: SettingsSlice, seq: number, fn: (value: T) => void) => (value: T): void => {
    if (isCurrent(slice, seq)) fn(value);
  };

  async function withPending<K extends keyof typeof pending>(
    key: K,
    setFlag: (value: boolean) => void,
    task: () => Promise<void>,
  ): Promise<void> {
    pending[key] += 1;
    setFlag(true);
    try {
      await task();
    } finally {
      pending[key] -= 1;
      if (pending[key] === 0) setFlag(false);
    }
  }

  async function mount(): Promise<void> {
    mountController?.abort();
    mountController = new AbortController();
    initialLoadController?.abort();
    const loadController = new AbortController();
    initialLoadController = loadController;

    const creditsSeq = nextSeq("credits");
    const prefsSeq = nextSeq("prefs");
    const identitiesSeq = nextSeq("identities");
    const auditSeq = userAuditLogEnabled ? nextSeq("auditLogs") : 0;

    await fetchInitialSettingsData(
      userAuditLogEnabled,
      {
        setCredits: guarded("credits", creditsSeq, sinks.setCredits),
        setPrefs: guarded("prefs", prefsSeq, (value) => {
          committedPrefs = value;
          latestPrefs = value;
          sinks.setPrefs(value);
        }),
        setIdentities: guarded("identities", identitiesSeq, sinks.setIdentities),
        setAuditLogs: guarded("auditLogs", auditSeq, sinks.setAuditLogs),
        setStatusMsg: sinks.setStatusMsg,
      },
      loadController.signal,
    );
  }

  async function syncAuditLogEnabled(enabled: boolean): Promise<void> {
    if (enabled === userAuditLogEnabled) return;
    userAuditLogEnabled = enabled;
    auditLoadController?.abort();
    auditLoadController = null;

    const auditSeq = nextSeq("auditLogs");
    if (!enabled) {
      sinks.setAuditLogs([]);
      return;
    }

    const controller = new AbortController();
    auditLoadController = controller;
    await refreshAuditLogs(guarded("auditLogs", auditSeq, sinks.setAuditLogs), controller.signal);
  }

  function dispose(): void {
    initialLoadController?.abort();
    initialLoadController = null;
    auditLoadController?.abort();
    auditLoadController = null;
    mountController?.abort();
    mountController = null;
  }

  async function savePrefs(patch: Partial<PreferencesData>): Promise<void> {
    const next: PreferencesData = { ...latestPrefs, ...patch };
    latestPrefs = next;
    const prefsSeq = nextSeq("prefs");
    const auditSeq = userAuditLogEnabled ? nextSeq("auditLogs") : 0;

    await withPending("prefs", sinks.setIsSavingPrefs, async () => {
      let saved = false;
      await savePreferences(next, {
        userAuditLogEnabled,
        setPrefs: (data) => {
          saved = true;
          if (isCurrent("prefs", prefsSeq)) {
            committedPrefs = data;
            latestPrefs = data;
            sinks.setPrefs(data);
          }
        },
        setAuditLogs: guarded("auditLogs", auditSeq, sinks.setAuditLogs),
        setStatusMsg: guarded("prefs", prefsSeq, sinks.setStatusMsg),
        isCurrent: () => isCurrent("prefs", prefsSeq),
        signal: mountController?.signal,
      });
      if (!saved && isCurrent("prefs", prefsSeq)) {
        latestPrefs = committedPrefs;
      }
    });
  }

  async function saveByok(rawInput: string, saveToD1: boolean): Promise<void> {
    const trimmed = rawInput.trim();
    if (!saveToD1) {
      setSessionByokKey(trimmed);
      sinks.setSessionByokActive(trimmed.length > 0);
      sinks.setStatusMsg(
        trimmed.length > 0
          ? "Key stored in this tab's session only (clears when tab closes)."
          : "Session key cleared.",
      );
      return;
    }
    if (trimmed.length < 8) {
      sinks.setStatusMsg("Enter a valid API key before saving to D1.");
      return;
    }

    const creditsSeq = nextSeq("credits");
    const auditSeq = userAuditLogEnabled ? nextSeq("auditLogs") : 0;
    await withPending("saveByok", sinks.setIsSavingByok, async () => {
      await saveByokToD1(trimmed, {
        userAuditLogEnabled,
        setCredits: guarded("credits", creditsSeq, sinks.setCredits),
        setAuditLogs: guarded("auditLogs", auditSeq, sinks.setAuditLogs),
        setStatusMsg: guarded("credits", creditsSeq, sinks.setStatusMsg),
        onSaved: () => {
          setSessionByokKey("");
          sinks.setSessionByokActive(false);
          sinks.setByokInput("");
        },
        isCurrent: () => isCurrent("credits", creditsSeq),
        signal: mountController?.signal,
      });
    });
  }

  async function handleDeleteSavedByok(): Promise<void> {
    const creditsSeq = nextSeq("credits");
    const auditSeq = userAuditLogEnabled ? nextSeq("auditLogs") : 0;
    await withPending("deleteByok", sinks.setIsDeletingByok, async () => {
      await deleteSavedByok({
        userAuditLogEnabled,
        setCredits: guarded("credits", creditsSeq, sinks.setCredits),
        setAuditLogs: guarded("auditLogs", auditSeq, sinks.setAuditLogs),
        setStatusMsg: guarded("credits", creditsSeq, sinks.setStatusMsg),
        isCurrent: () => isCurrent("credits", creditsSeq),
        signal: mountController?.signal,
      });
    });
  }

  async function unlink(provider: string): Promise<boolean> {
    const identitiesSeq = nextSeq("identities");
    const auditSeq = userAuditLogEnabled ? nextSeq("auditLogs") : 0;

    activeUnlinkProvider = provider;
    sinks.setUnlinkingProvider(provider);
    try {
      return await unlinkIdentity(provider, {
        userAuditLogEnabled,
        setIdentities: guarded("identities", identitiesSeq, sinks.setIdentities),
        setAuditLogs: guarded("auditLogs", auditSeq, sinks.setAuditLogs),
        setStatusMsg: guarded("identities", identitiesSeq, sinks.setStatusMsg),
        isCurrent: () => isCurrent("identities", identitiesSeq),
        signal: mountController?.signal,
      });
    } finally {
      if (activeUnlinkProvider === provider) {
        activeUnlinkProvider = null;
        sinks.setUnlinkingProvider(null);
      }
    }
  }

  return {
    mount,
    syncAuditLogEnabled,
    dispose,
    savePrefs,
    saveByok,
    deleteSavedByok: handleDeleteSavedByok,
    unlink,
  };
}

/**
 * Manages settings data loading, unmount AbortController cleanup, per-slice
 * request sequencing, and pending mutation flags for SettingsView.
 */
export function useSettingsData(userAuditLogEnabled: boolean): UseSettingsDataResult {
  const [credits, setCredits] = useState<CreditsData | null>(null);
  const [prefs, setPrefs] = useState<PreferencesData>(DEFAULT_PREFS);
  const [identities, setIdentities] = useState<readonly IdentityItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<readonly AuditEntry[]>([]);
  const [byokInput, setByokInput] = useState<string>(() => getSessionByokKey());
  const [sessionByokActive, setSessionByokActive] = useState<boolean>(
    () => getSessionByokKey().length > 0,
  );
  const [saveToD1, setSaveToD1] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [isSavingPrefs, setIsSavingPrefs] = useState(false);
  const [isSavingByok, setIsSavingByok] = useState(false);
  const [isDeletingByok, setIsDeletingByok] = useState(false);
  const [unlinkingProvider, setUnlinkingProvider] = useState<string | null>(null);

  const controllerRef = useRef<SettingsController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createSettingsController(userAuditLogEnabled, {
      setCredits,
      setPrefs,
      setIdentities,
      setAuditLogs,
      setByokInput,
      setSessionByokActive,
      setStatusMsg,
      setIsSavingPrefs,
      setIsSavingByok,
      setIsDeletingByok,
      setUnlinkingProvider,
    });
  }
  const controller = controllerRef.current;

  useEffect(() => {
    void controller.mount();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    void controller.syncAuditLogEnabled(userAuditLogEnabled);
  }, [controller, userAuditLogEnabled]);

  const handleSavePrefs = useCallback(
    (patch: Partial<PreferencesData>) => controller.savePrefs(patch),
    [controller],
  );
  const handleSaveByok = useCallback(
    async (e: FormEvent): Promise<void> => {
      e.preventDefault();
      await controller.saveByok(byokInput, saveToD1);
    },
    [byokInput, controller, saveToD1],
  );
  const handleDeleteSavedByok = useCallback(() => controller.deleteSavedByok(), [controller]);
  const handleUnlink = useCallback((provider: string) => controller.unlink(provider), [controller]);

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
    isSavingPrefs,
    isSavingByok,
    isDeletingByok,
    unlinkingProvider,
    handleSavePrefs,
    handleSaveByok,
    handleDeleteSavedByok,
    handleUnlink,
  };
}
