import { describe, expect, it } from "vitest";
import type { ApiResult } from "../../src/client/api.js";
import {
  createAdminActions,
  type AdminActionsController,
} from "../../src/client/components/admin/admin-actions.js";
import type {
  AdminAllowRow,
  AuditRow,
  OtlpRow,
  PromptRow,
  PromptVersionRow,
  SecretRow,
  SettingRow,
} from "../../src/client/components/admin/types.js";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolveFn: ((value: T) => void) | null = null;
  let rejectFn: ((reason?: unknown) => void) | null = null;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return {
    promise,
    resolve: (v: T) => resolveFn?.(v),
    reject: (r?: unknown) => rejectFn?.(r),
  };
}

function makeOk<TData>(data: TData, message = "ok"): ApiResult<TData> {
  const envelope: ApiEnvelope<TData> = {
    success: true, statusCode: 200, responseCode: "OK", message,
    requestId: "req_test", timestamp: "2026-12-28T00:00:00.000Z", data, error: null,
  };
  return { ok: true, status: 200, envelope };
}

function makeError<TData>(status: number, responseCode: string, message: string): ApiResult<TData> {
  const envelope: ApiEnvelope<TData> = {
    success: false, statusCode: status, responseCode, message,
    requestId: "req_err", timestamp: "2026-12-28T00:00:00.000Z",
    data: null, error: { code: responseCode, retryable: false },
  };
  return { ok: false, status, envelope };
}

interface RecordedCall {
  readonly path: string;
  readonly method: string;
  readonly signal: AbortSignal | null | undefined;
}

interface HarnessState {
  status: string | null;
  prompts: readonly PromptRow[];
  selectedSlug: string;
  versions: readonly PromptVersionRow[];
  draftMd: string;
  changeSummary: string;
  settings: readonly SettingRow[];
  secrets: readonly SecretRow[];
  otlp: readonly OtlpRow[];
  auditLogs: readonly AuditRow[];
  admins: readonly AdminAllowRow[];
  removingAdminKey: string | null;
}

function createHarness(
  handler: (path: string, init?: RequestInit) => Promise<ApiResult<unknown>>,
): { readonly state: HarnessState; readonly calls: RecordedCall[]; readonly actions: AdminActionsController } {
  const state: HarnessState = {
    status: null, prompts: [], selectedSlug: "", versions: [], draftMd: "", changeSummary: "",
    settings: [], secrets: [], otlp: [], auditLogs: [], admins: [], removingAdminKey: null,
  };
  const calls: RecordedCall[] = [];
  const noop = (): void => {};

  const apiFetchImpl = (async (path: string, _parser: unknown, init?: RequestInit) => {
    calls.push({ path, method: (init?.method ?? "GET").toUpperCase(), signal: init?.signal });
    return handler(path, init);
  }) as unknown as typeof import("../../src/client/api.js").apiFetch;

  const actions = createAdminActions({
    apiFetchImpl,
    getSelectedSlug: () => state.selectedSlug,
    setStatus: (n) => { state.status = n; },
    setPrompts: (n) => { state.prompts = n; },
    setSelectedSlug: (n) => { state.selectedSlug = n; },
    setVersions: (n) => { state.versions = n; },
    setDraftMd: (n) => { state.draftMd = n; },
    setChangeSummary: (n) => { state.changeSummary = n; },
    setSettings: (n) => { state.settings = n; },
    setSecrets: (n) => { state.secrets = n; },
    setSecretKey: noop,
    setSecretVal: noop,
    setOtlp: (n) => { state.otlp = n; },
    setOtlpName: noop,
    setOtlpUrl: noop,
    setOtlpAuth: noop,
    setAuditLogs: (n) => { state.auditLogs = n; },
    setDebugJson: noop,
    setAdmins: (n) => { state.admins = n; },
    setNewAdminId: noop,
    setRemovingAdminKey: (n) => { state.removingAdminKey = n; },
  });

  return { state, calls, actions };
}

function makePromptDetailPayload(slug: string, contentMd: string): unknown {
  return {
    prompt: { slug, title: slug, active_version_id: `v_${slug}` },
    versions: [
      { id: `v_${slug}`, version_number: 1, content_md: contentMd, status: "published", created_at: 100 },
    ],
  };
}

describe("AdminConsole tab caching, deferred audit fetches, and parallel prompts", () => {
  it("defers audit fetches on addAdmin and removeAdmin and clears removingAdminKey after admins reload", async () => {
    const adminsReload = createDeferred<ApiResult<unknown>>();
    let adminsGetCount = 0;

    const { state, calls, actions } = createHarness((path, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/api/admin/admins" && method === "POST") {
        return Promise.resolve(makeOk({ added: true }));
      }
      if (path.startsWith("/api/admin/admins/") && method === "DELETE") {
        return Promise.resolve(makeOk({ removed: true }));
      }
      if (path === "/api/admin/admins" && method === "GET") {
        adminsGetCount += 1;
        if (adminsGetCount === 3) return adminsReload.promise;
        return Promise.resolve(makeOk([{ provider: "discord", provider_user_id: "1", note: null }]));
      }
      if (path === "/api/admin/audit-logs") {
        return Promise.resolve(
          makeOk([
            {
              id: "aud_fresh",
              actorDisplay: "Admin",
              action: "admin.remove",
              summary: "Removed",
              requestId: "req_1",
              createdAt: 200,
            },
          ]),
        );
      }
      return Promise.resolve(makeOk([]));
    });

    await actions.loadTab("admins");
    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(1);

    await actions.addAdmin("discord", "2");
    await Promise.resolve();
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(1);
    expect(calls.filter((c) => c.path === "/api/admin/admins" && c.method === "GET")).toHaveLength(2);

    const removePromise = actions.removeAdmin("discord", "2");
    await Promise.resolve();
    await Promise.resolve();
    expect(state.removingAdminKey).toBe("discord:2");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(1);

    adminsReload.resolve(makeOk([{ provider: "discord", provider_user_id: "1", note: null }]));
    await removePromise;
    expect(state.removingAdminKey).toBeNull();
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(1);

    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(2);
    expect(state.auditLogs[0]?.id).toBe("aud_fresh");
  });

  it("skips fetches on clean tab switches and refetches when forced or marked dirty by mutations", async () => {
    const { calls, actions } = createHarness((path, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (path.includes("/versions") && method === "POST") {
        return Promise.resolve(makeOk({ versionNumber: 2 }));
      }
      if (path.startsWith("/api/admin/settings/") && method === "PATCH") {
        return Promise.resolve(makeOk({ updated: true }));
      }
      if (path.startsWith("/api/admin/secrets/") && method === "PUT") {
        return Promise.resolve(makeOk({ last4: "1234" }));
      }
      if (path === "/api/admin/observability/destinations" && method === "POST") {
        return Promise.resolve(
          makeOk({
            id: "d1",
            name: "OTLP",
            enabled: true,
            endpointUrl: "https://otel.example",
            authHeaderName: "Authorization",
            hasAuth: false,
          }),
        );
      }
      if (path.startsWith("/api/admin/prompts/")) {
        return Promise.resolve(makeOk(makePromptDetailPayload("intro", "# Intro")));
      }
      return Promise.resolve(makeOk([]));
    });

    await actions.loadTab("settings");
    await actions.loadTab("secrets");
    await actions.loadTab("settings");
    await actions.loadTab("secrets");
    expect(calls.filter((c) => c.path === "/api/admin/settings")).toHaveLength(1);
    expect(calls.filter((c) => c.path === "/api/admin/secrets")).toHaveLength(1);

    await actions.loadTab("settings", { force: true });
    expect(calls.filter((c) => c.path === "/api/admin/settings")).toHaveLength(2);

    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(1);

    await actions.publishPrompt("intro", "# Updated", "summary");
    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(2);

    await actions.updateSetting("credits.limit", "10");
    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(3);

    await actions.upsertSecret("API_KEY", "secret");
    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(4);

    await actions.addOtlp("dest", "https://otel.example", "");
    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(5);

    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(5);
  });

  it("keeps a tab dirty on HTTP error, network error, abort, or in-flight mutation so next visit retries", async () => {
    let settingsAttempt = 0;
    const abortedAudit = createDeferred<ApiResult<unknown>>();
    const inflightAudit = createDeferred<ApiResult<unknown>>();
    let auditAttempt = 0;

    const { state, calls, actions } = createHarness((path, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/api/admin/settings") {
        settingsAttempt += 1;
        if (settingsAttempt === 1) {
          return Promise.resolve(makeError(403, "FORBIDDEN", "View As User active"));
        }
        if (settingsAttempt === 2) {
          return Promise.reject(new TypeError("Network offline"));
        }
        return Promise.resolve(makeOk([{ key: "k", value_json: "1", description: null }]));
      }
      if (path === "/api/admin/audit-logs") {
        auditAttempt += 1;
        if (auditAttempt === 1) return abortedAudit.promise;
        if (auditAttempt === 2) return inflightAudit.promise;
        return Promise.resolve(makeOk([]));
      }
      if (path === "/api/admin/admins" && method === "POST") {
        return Promise.resolve(makeOk({ added: true }));
      }
      return Promise.resolve(makeOk([]));
    });

    await actions.loadTab("settings");
    expect(state.status).toBe("View As User active");
    await actions.loadTab("settings");
    expect(state.status).toBe("Network error while loading settings.");
    await actions.loadTab("settings");
    expect(state.settings).toHaveLength(1);
    await actions.loadTab("settings");
    expect(calls.filter((c) => c.path === "/api/admin/settings")).toHaveLength(3);

    state.status = null;
    const pAbort = actions.loadTab("audit");
    actions.dispose();
    abortedAudit.reject(new DOMException("Aborted", "AbortError"));
    await pAbort;
    expect(state.status).toBeNull();

    actions.setMounted(true);
    const pInflight = actions.loadTab("audit");
    await actions.addAdmin("discord", "99");
    inflightAudit.resolve(makeOk([]));
    await pInflight;

    await actions.loadTab("audit");
    expect(calls.filter((c) => c.path === "/api/admin/audit-logs")).toHaveLength(3);
  });

  it("parallelizes prompt list and detail fetches when selectedSlug is non-empty", async () => {
    const listDeferred = createDeferred<ApiResult<unknown>>();
    const detailDeferred = createDeferred<ApiResult<unknown>>();
    const startedPaths: string[] = [];

    const { state, actions } = createHarness((path) => {
      startedPaths.push(path);
      if (path === "/api/admin/prompts") return listDeferred.promise;
      if (path === "/api/admin/prompts/system-default") return detailDeferred.promise;
      return Promise.resolve(makeOk([]));
    });

    state.selectedSlug = "system-default";
    const loadPromise = actions.loadTab("prompts");

    expect(startedPaths).toEqual(["/api/admin/prompts", "/api/admin/prompts/system-default"]);

    detailDeferred.resolve(makeOk(makePromptDetailPayload("system-default", "# Parallel MD")));
    listDeferred.resolve(
      makeOk([{ slug: "system-default", title: "System Default", active_version_id: "v1" }]),
    );
    await loadPromise;

    expect(state.prompts).toHaveLength(1);
    expect(state.draftMd).toBe("# Parallel MD");
  });

  it("falls back to first returned slug or clears editor state when selectedSlug is missing", async () => {
    let returnEmpty = false;
    const { state, calls, actions } = createHarness((path) => {
      if (path === "/api/admin/prompts") {
        return Promise.resolve(
          makeOk(
            returnEmpty ? [] : [{ slug: "fallback-slug", title: "Fallback", active_version_id: "v1" }],
          ),
        );
      }
      if (path === "/api/admin/prompts/removed-slug") {
        return Promise.resolve(makeError(404, "NOT_FOUND", "Prompt not found."));
      }
      if (path === "/api/admin/prompts/fallback-slug") {
        return Promise.resolve(makeOk(makePromptDetailPayload("fallback-slug", "# Fallback MD")));
      }
      return Promise.resolve(makeOk([]));
    });

    state.selectedSlug = "removed-slug";
    await actions.loadTab("prompts");

    expect(state.selectedSlug).toBe("fallback-slug");
    expect(state.draftMd).toBe("# Fallback MD");
    expect(state.versions).toHaveLength(1);
    expect(state.status).toBeNull();
    expect(calls.map((c) => c.path)).toEqual([
      "/api/admin/prompts",
      "/api/admin/prompts/removed-slug",
      "/api/admin/prompts/fallback-slug",
    ]);

    returnEmpty = true;
    await actions.loadTab("prompts", { force: true });
    expect(state.selectedSlug).toBe("");
    expect(state.versions).toEqual([]);
    expect(state.draftMd).toBe("");
    expect(state.status).toBeNull();
  });
});
