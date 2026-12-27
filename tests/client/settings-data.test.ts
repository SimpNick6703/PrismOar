import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorEnvelope, okEnvelope } from "../../src/shared/api-envelope.js";
import type {
  AuditEntry,
  CreditsData,
  IdentityItem,
  PreferencesData,
} from "../../src/client/components/settings/parsers.js";
import {
  deleteSavedByok,
  fetchInitialSettingsData,
  saveByokToD1,
  savePreferences,
  unlinkIdentity,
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

    await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });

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
    await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(setStatusMsg).toHaveBeenCalledWith("Could not delete credential from D1.");
    expect(setCredits).not.toHaveBeenCalled();
    expect(setAuditLogs).not.toHaveBeenCalled();

    // Case 2: Non-JSON HTTP failure falls back to default error message
    setStatusMsg.mockClear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Bad Gateway", { status: 502 })));
    await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(setStatusMsg).toHaveBeenCalledWith("Failed to delete saved BYOK key.");

    // Case 3: Network rejection caught cleanly
    setStatusMsg.mockClear();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Network down")));
    await deleteSavedByok({
      userAuditLogEnabled: true,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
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
});
