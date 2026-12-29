import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorEnvelope, okEnvelope } from "../../src/shared/api-envelope.js";
import type {
  AuditEntry,
  CreditsData,
  IdentityItem,
  PreferencesData,
} from "../../src/client/components/settings/parsers.js";
import {
  createSettingsController,
  deleteSavedByok,
  fetchInitialSettingsData,
  saveByokToD1,
  savePreferences,
  unlinkIdentity,
  type SettingsControllerSinks,
} from "../../src/client/components/settings/useSettingsData.js";

const SAMPLE_CREDITS: CreditsData = {
  percentUsed: 30,
  dailyLimitInr: 50,
  expiresAt: "2026-12-31T00:00:00.000Z",
  byokSaved: true,
  byokExpiresAt: 1_800_000_000_000,
};

const SAMPLE_PREFS: PreferencesData = {
  moderationOptOut: true,
  docIntelProvider: "azure",
};

const SAMPLE_IDENTITIES: readonly IdentityItem[] = [
  { provider: "github", providerUserId: "gh_1", createdAt: 1_700_000_000_000 },
  { provider: "discord", providerUserId: "dc_2", createdAt: 1_700_000_001_000 },
];

const SAMPLE_AUDIT_LOGS: readonly AuditEntry[] = [
  {
    id: "aud_1",
    action: "preferences.update",
    summary: "Updated personal workspace preferences.",
    requestId: "req-12345678",
    createdAt: 1_700_000_002_000,
  },
];

function jsonOk<T>(data: T, requestId = "req-12345678"): Response {
  return new Response(
    JSON.stringify(okEnvelope({ requestId, data, message: "OK" })),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function jsonErr(statusCode: number, message: string): Response {
  return new Response(
    JSON.stringify(
      errorEnvelope({
        requestId: "req-err00001",
        statusCode,
        responseCode: "TEST_ERROR",
        message,
        retryable: false,
      }),
    ),
    { status: statusCode, headers: { "Content-Type": "application/json" } },
  );
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => {};
  let rejectFn: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

describe("useSettingsData parallel loads, abort cleanup, and scoped refreshes", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { cookie: "__Host-csrf=test-csrf-token" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("dispatches all 4 GET /api/me/* requests concurrently in 1 round-trip when audit log is enabled", async () => {
    const deferreds = new Map<string, Deferred<Response>>();
    const startedUrls: string[] = [];

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      startedUrls.push(url);
      const d = createDeferred<Response>();
      deferreds.set(url, d);
      return d.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setPrefs = vi.fn();
    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();

    const loadPromise = fetchInitialSettingsData(true, {
      setCredits,
      setPrefs,
      setIdentities,
      setAuditLogs,
    });

    // All 4 requests must already be dispatched before any single response resolves.
    expect(startedUrls).toEqual([
      "/api/me/credits",
      "/api/me/preferences",
      "/api/me/identities",
      "/api/me/audit-logs",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    deferreds.get("/api/me/credits")?.resolve(jsonOk(SAMPLE_CREDITS));
    deferreds.get("/api/me/preferences")?.resolve(jsonOk(SAMPLE_PREFS));
    deferreds.get("/api/me/identities")?.resolve(jsonOk(SAMPLE_IDENTITIES));
    deferreds.get("/api/me/audit-logs")?.resolve(jsonOk(SAMPLE_AUDIT_LOGS));

    await loadPromise;

    expect(setCredits).toHaveBeenCalledWith(SAMPLE_CREDITS);
    expect(setPrefs).toHaveBeenCalledWith(SAMPLE_PREFS);
    expect(setIdentities).toHaveBeenCalledWith(SAMPLE_IDENTITIES);
    expect(setAuditLogs).toHaveBeenCalledWith(SAMPLE_AUDIT_LOGS);
  });

  it("dispatches only 3 non-audit requests when userAuditLogEnabled is false", async () => {
    const startedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      startedUrls.push(url);
      if (url === "/api/me/credits") return jsonOk(SAMPLE_CREDITS);
      if (url === "/api/me/preferences") return jsonOk(SAMPLE_PREFS);
      if (url === "/api/me/identities") return jsonOk(SAMPLE_IDENTITIES);
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setPrefs = vi.fn();
    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();

    await fetchInitialSettingsData(false, {
      setCredits,
      setPrefs,
      setIdentities,
      setAuditLogs,
    });

    expect(startedUrls).toEqual([
      "/api/me/credits",
      "/api/me/preferences",
      "/api/me/identities",
    ]);
    expect(setCredits).toHaveBeenCalledTimes(1);
    expect(setPrefs).toHaveBeenCalledTimes(1);
    expect(setIdentities).toHaveBeenCalledTimes(1);
    expect(setAuditLogs).not.toHaveBeenCalled();
  });

  it("aborts in-flight initial load requests via AbortController and performs zero state updates", async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setPrefs = vi.fn();
    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();
    const controller = new AbortController();

    const loadPromise = fetchInitialSettingsData(
      true,
      { setCredits, setPrefs, setIdentities, setAuditLogs },
      controller.signal,
    );

    expect(signals).toHaveLength(4);
    controller.abort();

    await expect(loadPromise).resolves.toBeUndefined();
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(setCredits).not.toHaveBeenCalled();
    expect(setPrefs).not.toHaveBeenCalled();
    expect(setIdentities).not.toHaveBeenCalled();
    expect(setAuditLogs).not.toHaveBeenCalled();
  });

  it("savePreferences applies PATCH response directly and refreshes only audit-logs when enabled", async () => {
    const calls: Array<{ readonly method: string; readonly url: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });
      if (method === "PATCH" && url === "/api/me/preferences") {
        return jsonOk(SAMPLE_PREFS, "req-prefs999");
      }
      if (method === "GET" && url === "/api/me/audit-logs") {
        return jsonOk(SAMPLE_AUDIT_LOGS);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setPrefs = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    await savePreferences(SAMPLE_PREFS, {
      userAuditLogEnabled: true,
      setPrefs,
      setAuditLogs,
      setStatusMsg,
    });

    expect(calls).toEqual([
      { method: "PATCH", url: "/api/me/preferences" },
      { method: "GET", url: "/api/me/audit-logs" },
    ]);
    expect(setPrefs).toHaveBeenCalledWith(SAMPLE_PREFS);
    expect(setAuditLogs).toHaveBeenCalledWith(SAMPLE_AUDIT_LOGS);
    expect(setStatusMsg).toHaveBeenCalledWith("Preferences saved (req-pref).");

    calls.length = 0;
    setAuditLogs.mockClear();

    await savePreferences(SAMPLE_PREFS, {
      userAuditLogEnabled: false,
      setPrefs,
      setAuditLogs,
      setStatusMsg,
    });

    expect(calls).toEqual([{ method: "PATCH", url: "/api/me/preferences" }]);
    expect(setAuditLogs).not.toHaveBeenCalled();
  });

  it("saveByokToD1 refreshes only credits and conditional audit-logs in parallel", async () => {
    const calls: Array<{ readonly method: string; readonly url: string }> = [];
    const deferreds = new Map<string, Deferred<Response>>();

    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });
      if (method === "POST" && url === "/api/settings/sarvam") {
        return Promise.resolve(jsonOk({ saved: true, last4: "7890" }));
      }
      if (method === "GET" && (url === "/api/me/credits" || url === "/api/me/audit-logs")) {
        const d = createDeferred<Response>();
        deferreds.set(url, d);
        return d.promise;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();
    const onSaved = vi.fn();

    const savePromise = saveByokToD1("sk_test_1234567890", {
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
      onSaved,
    });

    // Wait a microtask for POST to resolve and parallel follow-ups to dispatch.
    await vi.waitFor(() => {
      expect(deferreds.size).toBe(2);
    });
    expect(calls).toEqual([
      { method: "POST", url: "/api/settings/sarvam" },
      { method: "GET", url: "/api/me/credits" },
      { method: "GET", url: "/api/me/audit-logs" },
    ]);

    deferreds.get("/api/me/credits")?.resolve(jsonOk(SAMPLE_CREDITS));
    deferreds.get("/api/me/audit-logs")?.resolve(jsonOk(SAMPLE_AUDIT_LOGS));

    await savePromise;

    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(setStatusMsg).toHaveBeenCalledWith("Encrypted key saved (ending 7890, 15d TTL).");
    expect(setCredits).toHaveBeenCalledWith(SAMPLE_CREDITS);
    expect(setAuditLogs).toHaveBeenCalledWith(SAMPLE_AUDIT_LOGS);
  });

  it("deleteSavedByok refreshes only credits and conditional audit-logs on success", async () => {
    const calls: Array<{ readonly method: string; readonly url: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });
      if (method === "DELETE" && url === "/api/settings/sarvam") {
        return jsonOk({ deleted: true });
      }
      if (method === "GET" && url === "/api/me/credits") {
        return jsonOk({ ...SAMPLE_CREDITS, byokSaved: false, byokExpiresAt: null });
      }
      if (method === "GET" && url === "/api/me/audit-logs") {
        return jsonOk(SAMPLE_AUDIT_LOGS);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    const result = await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });

    expect(result).toBe(true);
    expect(calls).toEqual([
      { method: "DELETE", url: "/api/settings/sarvam" },
      { method: "GET", url: "/api/me/credits" },
      { method: "GET", url: "/api/me/audit-logs" },
    ]);
    expect(setStatusMsg).toHaveBeenCalledWith("Saved BYOK key removed from D1.");
    expect(setCredits).toHaveBeenCalledTimes(1);
    expect(setAuditLogs).toHaveBeenCalledTimes(1);
  });

  it("deleteSavedByok surfaces clear error status on HTTP failure and network error", async () => {
    const setCredits = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    // Case 1: Server returns structured error envelope
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonErr(500, "Could not delete credential from D1.")),
    );
    const errEnvelopeResult = await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(errEnvelopeResult).toBe(false);
    expect(setStatusMsg).toHaveBeenCalledWith("Could not delete credential from D1.");
    expect(setCredits).not.toHaveBeenCalled();
    expect(setAuditLogs).not.toHaveBeenCalled();

    // Case 2: Non-JSON HTTP failure falls back to default error message
    setStatusMsg.mockClear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Bad Gateway", { status: 502 })));
    const nonJsonResult = await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(nonJsonResult).toBe(false);
    expect(setStatusMsg).toHaveBeenCalledWith("Failed to delete saved BYOK key.");

    // Case 3: Network rejection caught cleanly
    setStatusMsg.mockClear();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Network down")));
    const networkErrResult = await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(networkErrResult).toBe(false);
    expect(setStatusMsg).toHaveBeenCalledWith("Failed to delete saved BYOK key.");
  });

  it("unlinkIdentity refreshes only identities and conditional audit-logs in parallel", async () => {
    const calls: Array<{ readonly method: string; readonly url: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });
      if (method === "DELETE" && url === "/api/me/identities/discord") {
        return jsonOk({ unlinked: true });
      }
      if (method === "GET" && url === "/api/me/identities") {
        return jsonOk([SAMPLE_IDENTITIES[0]]);
      }
      if (method === "GET" && url === "/api/me/audit-logs") {
        return jsonOk(SAMPLE_AUDIT_LOGS);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    await unlinkIdentity("discord", {
      userAuditLogEnabled: true,
      setIdentities,
      setAuditLogs,
      setStatusMsg,
    });

    expect(calls).toEqual([
      { method: "DELETE", url: "/api/me/identities/discord" },
      { method: "GET", url: "/api/me/identities" },
      { method: "GET", url: "/api/me/audit-logs" },
    ]);
    expect(setStatusMsg).toHaveBeenCalledWith("Unlinked discord.");
    expect(setIdentities).toHaveBeenCalledWith([SAMPLE_IDENTITIES[0]]);
    expect(setAuditLogs).toHaveBeenCalledWith(SAMPLE_AUDIT_LOGS);
  });

  it("surfaces clear error messages on network errors in sibling mutations", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Offline")));

    const setPrefs = vi.fn();
    const setCredits = vi.fn();
    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    await savePreferences(SAMPLE_PREFS, {
      userAuditLogEnabled: true,
      setPrefs,
      setAuditLogs,
      setStatusMsg,
    });
    expect(setStatusMsg).toHaveBeenLastCalledWith("Could not save preferences.");

    await saveByokToD1("sk_test_1234567890", {
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(setStatusMsg).toHaveBeenLastCalledWith("Failed to save encrypted key.");

    await unlinkIdentity("discord", {
      userAuditLogEnabled: true,
      setIdentities,
      setAuditLogs,
      setStatusMsg,
    });
    expect(setStatusMsg).toHaveBeenLastCalledWith("Cannot unlink last identity.");
  });

  it("fetchInitialSettingsData populates successful slices and sets statusMsg on partial failure", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/me/credits") return jsonOk(SAMPLE_CREDITS);
      if (url === "/api/me/preferences") throw new TypeError("Network timeout");
      if (url === "/api/me/identities") return jsonErr(500, "Identities unavailable");
      if (url === "/api/me/audit-logs") return jsonOk(SAMPLE_AUDIT_LOGS);
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setPrefs = vi.fn();
    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    await fetchInitialSettingsData(true, {
      setCredits,
      setPrefs,
      setIdentities,
      setAuditLogs,
      setStatusMsg,
    });

    expect(setCredits).toHaveBeenCalledWith(SAMPLE_CREDITS);
    expect(setPrefs).not.toHaveBeenCalled();
    expect(setIdentities).not.toHaveBeenCalled();
    expect(setAuditLogs).toHaveBeenCalledWith(SAMPLE_AUDIT_LOGS);
    expect(setStatusMsg).toHaveBeenCalledWith("Some settings could not be loaded.");
  });

  it("deleteSavedByok treats HTTP 200 with deleted:false as failure and skips refreshes", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "DELETE" && url === "/api/settings/sarvam") {
        return jsonOk({ deleted: false });
      }
      throw new Error(`Unexpected refresh: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setCredits = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    const result = await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });

    expect(result).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(setStatusMsg).toHaveBeenCalledWith("Failed to delete saved BYOK key.");
    expect(setCredits).not.toHaveBeenCalled();
    expect(setAuditLogs).not.toHaveBeenCalled();
  });

  it("deleteSavedByok returns false on abort and superseded requests without updating status", async () => {
    const abortController = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }),
    );

    const setCredits = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    const abortPromise = deleteSavedByok({
      userAuditLogEnabled: false,
      setCredits,
      setAuditLogs,
      setStatusMsg,
      signal: abortController.signal,
    });
    abortController.abort();
    expect(await abortPromise).toBe(false);
    expect(setStatusMsg).not.toHaveBeenCalled();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonOk({ deleted: true })));
    const supersededResult = await deleteSavedByok({
      userAuditLogEnabled: false,
      setCredits,
      setAuditLogs,
      setStatusMsg,
      isCurrent: () => false,
    });
    expect(supersededResult).toBe(false);
    expect(setCredits).not.toHaveBeenCalled();
    expect(setStatusMsg).not.toHaveBeenCalled();
  });

  it("unlinkIdentity treats HTTP 200 with unlinked:false as failure and skips refreshes", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "DELETE" && url === "/api/me/identities/discord") {
        return jsonOk({ unlinked: false });
      }
      throw new Error(`Unexpected refresh: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    const result = await unlinkIdentity("discord", {
      userAuditLogEnabled: true,
      setIdentities,
      setAuditLogs,
      setStatusMsg,
    });

    expect(result).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(setStatusMsg).toHaveBeenCalledWith("Failed to unlink discord.");
    expect(setIdentities).not.toHaveBeenCalled();
    expect(setAuditLogs).not.toHaveBeenCalled();
  });
});

interface ControllerHarness {
  readonly state: {
    credits: CreditsData | null;
    prefs: PreferencesData;
    identities: readonly IdentityItem[];
    auditLogs: readonly AuditEntry[];
    byokInput: string;
    sessionByokActive: boolean;
    statusMsg: string | null;
    isSavingPrefs: boolean;
    isSavingByok: boolean;
    isDeletingByok: boolean;
    unlinkingProvider: string | null;
  };
  readonly sinks: SettingsControllerSinks;
}

function createHarness(): ControllerHarness {
  const state: ControllerHarness["state"] = {
    credits: null,
    prefs: { moderationOptOut: false, docIntelProvider: "sarvam" },
    identities: [],
    auditLogs: [],
    byokInput: "",
    sessionByokActive: false,
    statusMsg: null,
    isSavingPrefs: false,
    isSavingByok: false,
    isDeletingByok: false,
    unlinkingProvider: null,
  };
  const sinks: SettingsControllerSinks = {
    setCredits: (v) => {
      state.credits = v;
    },
    setPrefs: (v) => {
      state.prefs = v;
    },
    setIdentities: (v) => {
      state.identities = v;
    },
    setAuditLogs: (v) => {
      state.auditLogs = v;
    },
    setByokInput: (v) => {
      state.byokInput = v;
    },
    setSessionByokActive: (v) => {
      state.sessionByokActive = v;
    },
    setStatusMsg: (v) => {
      state.statusMsg = v;
    },
    setIsSavingPrefs: (v) => {
      state.isSavingPrefs = v;
    },
    setIsSavingByok: (v) => {
      state.isSavingByok = v;
    },
    setIsDeletingByok: (v) => {
      state.isDeletingByok = v;
    },
    setUnlinkingProvider: (v) => {
      state.unlinkingProvider = v;
    },
  };
  return { state, sinks };
}

describe("createSettingsController hook state, validation, abort, toggle, and race guards", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { cookie: "__Host-csrf=test-csrf-token" });
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("validates handleSaveByok for session-only storage, short D1 keys, and D1 pending state", async () => {
    const saveDeferred = createDeferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url === "/api/settings/sarvam") {
        return saveDeferred.promise;
      }
      if (method === "GET" && url === "/api/me/credits") {
        return Promise.resolve(jsonOk(SAMPLE_CREDITS));
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { state, sinks } = createHarness();
    const controller = createSettingsController(false, sinks);

    // 1. Session-only save does not call fetch
    await controller.saveByok("  sk_session_1234  ", false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.sessionByokActive).toBe(true);
    expect(state.statusMsg).toContain("session only");

    // 2. Session-only clear
    await controller.saveByok("   ", false);
    expect(state.sessionByokActive).toBe(false);
    expect(state.statusMsg).toBe("Session key cleared.");

    // 3. D1 save rejects keys shorter than 8 chars without network call
    await controller.saveByok("short", true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.statusMsg).toBe("Enter a valid API key before saving to D1.");
    expect(state.isSavingByok).toBe(false);

    // 4. Valid D1 save toggles isSavingByok while in-flight and clears input on success
    state.byokInput = "sk_live_12345678";
    const savePromise = controller.saveByok(state.byokInput, true);
    expect(state.isSavingByok).toBe(true);

    saveDeferred.resolve(jsonOk({ saved: true, last4: "5678" }));
    await savePromise;

    expect(state.isSavingByok).toBe(false);
    expect(state.byokInput).toBe("");
    expect(state.sessionByokActive).toBe(false);
    expect(state.credits).toEqual(SAMPLE_CREDITS);
    expect(state.statusMsg).toBe("Encrypted key saved (ending 5678, 15d TTL).");
  });

  it("aborts in-flight initial load and mutations on dispose without updating state", async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { state, sinks } = createHarness();
    const controller = createSettingsController(true, sinks);

    const mountPromise = controller.mount();
    const prefsPromise = controller.savePrefs({ moderationOptOut: true });
    expect(signals.length).toBeGreaterThanOrEqual(5);

    controller.dispose();
    await Promise.all([mountPromise, prefsPromise]);

    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(state.credits).toBeNull();
    expect(state.identities).toEqual([]);
    expect(state.auditLogs).toEqual([]);
    expect(state.statusMsg).toBeNull();
  });

  it("clears auditLogs when userAuditLogEnabled toggles false without refetching other slices", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === "/api/me/credits") return jsonOk(SAMPLE_CREDITS);
      if (url === "/api/me/preferences") return jsonOk(SAMPLE_PREFS);
      if (url === "/api/me/identities") return jsonOk(SAMPLE_IDENTITIES);
      if (url === "/api/me/audit-logs") return jsonOk(SAMPLE_AUDIT_LOGS);
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { state, sinks } = createHarness();
    const controller = createSettingsController(true, sinks);
    await controller.mount();

    expect(state.auditLogs).toEqual(SAMPLE_AUDIT_LOGS);
    requestedUrls.length = 0;

    // Toggle false: immediately clears auditLogs and makes zero network requests
    await controller.syncAuditLogEnabled(false);
    expect(state.auditLogs).toEqual([]);
    expect(requestedUrls).toEqual([]);
    expect(state.credits).toEqual(SAMPLE_CREDITS);
    expect(state.prefs).toEqual(SAMPLE_PREFS);
    expect(state.identities).toEqual(SAMPLE_IDENTITIES);

    // Toggle back to true: fetches ONLY /api/me/audit-logs
    await controller.syncAuditLogEnabled(true);
    expect(requestedUrls).toEqual(["/api/me/audit-logs"]);
    expect(state.auditLogs).toEqual(SAMPLE_AUDIT_LOGS);
  });

  it("merges rapid partial preference patches against latest state and ignores out-of-order responses", async () => {
    const patchPayloads: PreferencesData[] = [];
    const patchDeferreds: Array<Deferred<Response>> = [];

    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH" && url === "/api/me/preferences") {
        patchPayloads.push(JSON.parse(String(init?.body)) as PreferencesData);
        const d = createDeferred<Response>();
        patchDeferreds.push(d);
        return d.promise;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { state, sinks } = createHarness();
    const controller = createSettingsController(false, sinks);

    // Fire two rapid partial updates before either resolves
    const p1 = controller.savePrefs({ moderationOptOut: true });
    const p2 = controller.savePrefs({ docIntelProvider: "azure" });
    expect(state.isSavingPrefs).toBe(true);

    // Second PATCH must include the first partial update (no stale spread loss)
    expect(patchPayloads).toEqual([
      { moderationOptOut: true, docIntelProvider: "sarvam" },
      { moderationOptOut: true, docIntelProvider: "azure" },
    ]);

    // Newer second response resolves first
    patchDeferreds[1]?.resolve(
      jsonOk({ moderationOptOut: true, docIntelProvider: "azure" }, "req-second02"),
    );
    await p2;
    expect(state.prefs).toEqual({ moderationOptOut: true, docIntelProvider: "azure" });
    expect(state.statusMsg).toBe("Preferences saved (req-seco).");
    expect(state.isSavingPrefs).toBe(true);

    // Slower first response resolves later and must NOT overwrite newer prefs or statusMsg
    patchDeferreds[0]?.resolve(
      jsonOk({ moderationOptOut: true, docIntelProvider: "sarvam" }, "req-first001"),
    );
    await p1;
    expect(state.prefs).toEqual({ moderationOptOut: true, docIntelProvider: "azure" });
    expect(state.statusMsg).toBe("Preferences saved (req-seco).");
    expect(state.isSavingPrefs).toBe(false);
  });

  it("prevents slow initial load and out-of-order BYOK/unlink mutations from overwriting newer slices", async () => {
    const initialCredits = createDeferred<Response>();
    const initialIdentities = createDeferred<Response>();
    const saveCreditsRefresh = createDeferred<Response>();
    const deleteCreditsRefresh = createDeferred<Response>();
    let creditsGets = 0;

    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url === "/api/me/credits") {
        creditsGets += 1;
        if (creditsGets === 1) return initialCredits.promise;
        if (creditsGets === 2) return saveCreditsRefresh.promise;
        return deleteCreditsRefresh.promise;
      }
      if (method === "GET" && url === "/api/me/preferences") {
        return Promise.resolve(jsonOk(SAMPLE_PREFS));
      }
      if (method === "GET" && url === "/api/me/identities") {
        return initialIdentities.promise;
      }
      if (method === "POST" && url === "/api/settings/sarvam") {
        return Promise.resolve(jsonOk({ saved: true, last4: "9999" }));
      }
      if (method === "DELETE" && url === "/api/settings/sarvam") {
        return Promise.resolve(jsonOk({ deleted: true }));
      }
      if (method === "DELETE" && url === "/api/me/identities/discord") {
        return Promise.resolve(jsonOk({ unlinked: true }));
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { state, sinks } = createHarness();
    const controller = createSettingsController(false, sinks);

    // Start slow initial load
    const mountPromise = controller.mount();

    // Start saveByok and wait until its follow-up credit refresh is in-flight
    const savePromise = controller.saveByok("sk_live_99999999", true);
    await vi.waitFor(() => {
      expect(creditsGets).toBe(2);
    });

    // Now start deleteSavedByok while saveByok's credit refresh is still pending
    const deletePromise = controller.deleteSavedByok();
    expect(state.isDeletingByok).toBe(true);

    // Wait for deleteSavedByok's credit refresh to start
    await vi.waitFor(() => {
      expect(creditsGets).toBe(3);
    });

    const deletedCredits: CreditsData = {
      ...SAMPLE_CREDITS,
      byokSaved: false,
      byokExpiresAt: null,
    };
    // Newer delete refresh resolves first
    deleteCreditsRefresh.resolve(jsonOk(deletedCredits));
    const deleteOk = await deletePromise;
    expect(deleteOk).toBe(true);
    expect(state.isDeletingByok).toBe(false);
    expect(state.credits).toEqual(deletedCredits);

    // Older save refresh and even older initial credits resolve later -> ignored!
    saveCreditsRefresh.resolve(jsonOk(SAMPLE_CREDITS));
    initialCredits.resolve(jsonOk({ ...SAMPLE_CREDITS, percentUsed: 99 }));
    initialIdentities.resolve(jsonOk(SAMPLE_IDENTITIES));
    await Promise.all([savePromise, mountPromise]);

    expect(state.credits).toEqual(deletedCredits);
    expect(state.identities).toEqual(SAMPLE_IDENTITIES);

    // Verify unlinkingProvider tracks pending state and resets cleanly
    const unlinkDeferred = createDeferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE" && url === "/api/me/identities/discord") {
          return unlinkDeferred.promise;
        }
        if (method === "GET" && url === "/api/me/identities") {
          return Promise.resolve(jsonOk([SAMPLE_IDENTITIES[0]]));
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      }),
    );

    const unlinkPromise = controller.unlink("discord");
    expect(state.unlinkingProvider).toBe("discord");
    unlinkDeferred.resolve(jsonOk({ unlinked: true }));
    const ok = await unlinkPromise;
    expect(ok).toBe(true);
    expect(state.unlinkingProvider).toBeNull();
    expect(state.identities).toEqual([SAMPLE_IDENTITIES[0]]);
  });
});
