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
    resolve: (value: T) => {
      resolveFn?.(value);
    },
    reject: (reason?: unknown) => {
      rejectFn?.(reason);
    },
  };
}

function makeOkResult<TData>(data: TData, message = "ok"): ApiResult<TData> {
  const envelope: ApiEnvelope<TData> = {
    success: true,
    statusCode: 200,
    responseCode: "OK",
    message,
    requestId: "req_test",
    timestamp: "2026-12-28T00:00:00.000Z",
    data,
    error: null,
  };
  return { ok: true, status: 200, envelope };
}

function makeErrorResult<TData>(
  status: number,
  responseCode: string,
  message: string,
): ApiResult<TData> {
  const envelope: ApiEnvelope<TData> = {
    success: false,
    statusCode: status,
    responseCode,
    message,
    requestId: "req_err",
    timestamp: "2026-12-28T00:00:00.000Z",
    data: null,
    error: { code: responseCode, retryable: false },
  };
  return { ok: false, status, envelope };
}

interface RecordedCall {
  readonly path: string;
  readonly init: RequestInit | undefined;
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
  secretKey: string;
  secretVal: string;
  otlp: readonly OtlpRow[];
  otlpName: string;
  otlpUrl: string;
  otlpAuth: string;
  auditLogs: readonly AuditRow[];
  debugJson: string | null;
  admins: readonly AdminAllowRow[];
  newAdminId: string;
  removingAdminKey: string | null;
}

function createHarness(
  handler: (path: string, init?: RequestInit) => Promise<ApiResult<unknown>>,
): {
  readonly state: HarnessState;
  readonly calls: RecordedCall[];
  readonly actions: AdminActionsController;
} {
  const state: HarnessState = {
    status: null,
    prompts: [],
    selectedSlug: "",
    versions: [],
    draftMd: "",
    changeSummary: "",
    settings: [],
    secrets: [],
    secretKey: "",
    secretVal: "",
    otlp: [],
    otlpName: "",
    otlpUrl: "",
    otlpAuth: "",
    auditLogs: [],
    debugJson: null,
    admins: [],
    newAdminId: "",
    removingAdminKey: null,
  };
  const calls: RecordedCall[] = [];

  const apiFetchImpl = (async (path: string, _parser: unknown, init?: RequestInit) => {
    calls.push({ path, init });
    return handler(path, init);
  }) as unknown as typeof import("../../src/client/api.js").apiFetch;

  const actions = createAdminActions({
    apiFetchImpl,
    getSelectedSlug: () => state.selectedSlug,
    setStatus: (next) => {
      state.status = next;
    },
    setPrompts: (next) => {
      state.prompts = next;
    },
    setSelectedSlug: (next) => {
      state.selectedSlug = next;
    },
    setVersions: (next) => {
      state.versions = next;
    },
    setDraftMd: (next) => {
      state.draftMd = next;
    },
    setChangeSummary: (next) => {
      state.changeSummary = next;
    },
    setSettings: (next) => {
      state.settings = next;
    },
    setSecrets: (next) => {
      state.secrets = next;
    },
    setSecretKey: (next) => {
      state.secretKey = next;
    },
    setSecretVal: (next) => {
      state.secretVal = next;
    },
    setOtlp: (next) => {
      state.otlp = next;
    },
    setOtlpName: (next) => {
      state.otlpName = next;
    },
    setOtlpUrl: (next) => {
      state.otlpUrl = next;
    },
    setOtlpAuth: (next) => {
      state.otlpAuth = next;
    },
    setAuditLogs: (next) => {
      state.auditLogs = next;
    },
    setDebugJson: (next) => {
      state.debugJson = next;
    },
    setAdmins: (next) => {
      state.admins = next;
    },
    setNewAdminId: (next) => {
      state.newAdminId = next;
    },
    setRemovingAdminKey: (next) => {
      state.removingAdminKey = next;
    },
  });

  return { state, calls, actions };
}

describe("AdminConsole async actions", () => {
  it("drops stale out-of-order prompt detail responses and aborts superseded requests", async () => {
    const first = createDeferred<ApiResult<unknown>>();
    const second = createDeferred<ApiResult<unknown>>();
    const signals: AbortSignal[] = [];

    const { state, actions } = createHarness((path, init) => {
      if (init?.signal !== undefined && init.signal !== null) {
        signals.push(init.signal);
      }
      if (path.endsWith("/prompt-a")) return first.promise;
      return second.promise;
    });

    const pA = actions.loadPromptDetail("prompt-a");
    const pB = actions.loadPromptDetail("prompt-b");

    expect(state.selectedSlug).toBe("prompt-b");
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    second.resolve(
      makeOkResult({
        prompt: { slug: "prompt-b", title: "Prompt B", active_version_id: "v2" },
        versions: [
          {
            id: "v2",
            version_number: 2,
            content_md: "# Prompt B markdown",
            status: "published",
            created_at: 200,
          },
        ],
      }),
    );
    await pB;

    expect(state.draftMd).toBe("# Prompt B markdown");
    expect(state.versions).toHaveLength(1);
    expect(state.versions[0]?.id).toBe("v2");

    // Late-resolving prompt A response must not overwrite prompt B's editor state.
    first.resolve(
      makeOkResult({
        prompt: { slug: "prompt-a", title: "Prompt A", active_version_id: "v1" },
        versions: [
          {
            id: "v1",
            version_number: 1,
            content_md: "# Stale Prompt A markdown",
            status: "published",
            created_at: 100,
          },
        ],
      }),
    );
    await pA;

    expect(state.selectedSlug).toBe("prompt-b");
    expect(state.draftMd).toBe("# Prompt B markdown");
    expect(state.versions[0]?.id).toBe("v2");
    expect(state.status).toBeNull();
  });

  it("ignores abort rejections on superseded prompt detail loads without setting error status", async () => {
    const first = createDeferred<ApiResult<unknown>>();
    const second = createDeferred<ApiResult<unknown>>();

    const { state, actions } = createHarness((path) => {
      if (path.endsWith("/prompt-a")) return first.promise;
      return second.promise;
    });

    const pA = actions.loadPromptDetail("prompt-a");
    const pB = actions.loadPromptDetail("prompt-b");

    first.reject(new DOMException("The operation was aborted.", "AbortError"));
    await pA;
    expect(state.status).toBeNull();

    second.resolve(
      makeOkResult({
        prompt: { slug: "prompt-b", title: "Prompt B", active_version_id: "v2" },
        versions: [
          {
            id: "v2",
            version_number: 2,
            content_md: "# Prompt B",
            status: "published",
            created_at: 200,
          },
        ],
      }),
    );
    await pB;
    expect(state.draftMd).toBe("# Prompt B");
    expect(state.status).toBeNull();
  });

  it("uses per-tab tokens so concurrent admins and audit loads do not cancel each other", async () => {
    const adminsDeferred = createDeferred<ApiResult<unknown>>();
    const auditDeferred = createDeferred<ApiResult<unknown>>();
    const signalsByPath = new Map<string, AbortSignal>();

    const { state, actions } = createHarness((path, init) => {
      if (init?.signal !== undefined && init.signal !== null) {
        signalsByPath.set(path, init.signal);
      }
      if (path === "/api/admin/admins") return adminsDeferred.promise;
      if (path === "/api/admin/audit-logs") return auditDeferred.promise;
      return Promise.resolve(makeOkResult([]));
    });

    const pAdmins = actions.loadTab("admins");
    const pAudit = actions.loadTab("audit");

    expect(signalsByPath.get("/api/admin/admins")?.aborted).toBe(false);
    expect(signalsByPath.get("/api/admin/audit-logs")?.aborted).toBe(false);

    auditDeferred.resolve(
      makeOkResult([
        {
          id: "aud_1",
          actorDisplay: "Admin",
          action: "admin.add",
          summary: "Added admin",
          requestId: "req_1",
          createdAt: 1000,
        },
      ]),
    );
    adminsDeferred.resolve(
      makeOkResult([{ provider: "discord", provider_user_id: "123", note: null }]),
    );

    await Promise.all([pAdmins, pAudit]);

    expect(state.admins).toHaveLength(1);
    expect(state.admins[0]?.provider_user_id).toBe("123");
    expect(state.auditLogs).toHaveLength(1);
    expect(state.auditLogs[0]?.id).toBe("aud_1");
  });

  it("aborts and drops stale same-tab responses when loadTab is called twice for the same tab", async () => {
    const first = createDeferred<ApiResult<unknown>>();
    const second = createDeferred<ApiResult<unknown>>();
    const signals: AbortSignal[] = [];
    let count = 0;

    const { state, actions } = createHarness((_path, init) => {
      count += 1;
      if (init?.signal !== undefined && init.signal !== null) {
        signals.push(init.signal);
      }
      return count === 1 ? first.promise : second.promise;
    });

    const p1 = actions.loadTab("settings");
    const p2 = actions.loadTab("settings");

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    second.resolve(
      makeOkResult([{ key: "k", value_json: "\"newer\"", description: "new" }]),
    );
    await p2;
    expect(state.settings[0]?.value_json).toBe("\"newer\"");

    first.resolve(
      makeOkResult([{ key: "k", value_json: "\"older\"", description: "old" }]),
    );
    await p1;
    expect(state.settings[0]?.value_json).toBe("\"newer\"");
  });

  it("aborts active requests and suppresses late updates when disposed on unmount", async () => {
    const tabDeferred = createDeferred<ApiResult<unknown>>();
    const promptDeferred = createDeferred<ApiResult<unknown>>();
    const signals: AbortSignal[] = [];

    const { state, actions } = createHarness((path, init) => {
      if (init?.signal !== undefined && init.signal !== null) {
        signals.push(init.signal);
      }
      if (path === "/api/admin/settings") return tabDeferred.promise;
      return promptDeferred.promise;
    });

    const pTab = actions.loadTab("settings");
    const pPrompt = actions.loadPromptDetail("intro");

    actions.dispose();
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);

    tabDeferred.reject(new DOMException("Aborted", "AbortError"));
    promptDeferred.resolve(
      makeOkResult({
        prompt: { slug: "intro", title: "Intro", active_version_id: "v1" },
        versions: [
          {
            id: "v1",
            version_number: 1,
            content_md: "# Late",
            status: "published",
            created_at: 1,
          },
        ],
      }),
    );

    await Promise.all([pTab, pPrompt]);
    expect(state.status).toBeNull();
    expect(state.draftMd).toBe("");
    expect(state.settings).toEqual([]);
  });

  it("encodes dynamic path segments across all admin endpoints", async () => {
    const { calls, actions } = createHarness((path) => {
      if (path.includes("/versions")) {
        return Promise.resolve(makeOkResult({ versionNumber: 3 }));
      }
      if (path.includes("/test")) {
        return Promise.resolve(makeOkResult({ ok: true }));
      }
      if (path.startsWith("/api/admin/admins/")) {
        return Promise.resolve(makeOkResult({ removed: true }));
      }
      return Promise.resolve(makeOkResult({ updated: true }));
    });

    const raw = "../a/b?x=1#frag";
    const encoded = encodeURIComponent(raw);

    await actions.loadPromptDetail(raw);
    await actions.publishPrompt(raw, "# md", "summary");
    await actions.updateSetting(raw, "{\"enabled\":true}");
    await actions.upsertSecret(`  ${raw}  `, "secret-value");
    await actions.testOtlp(raw);
    await actions.lookupDebug(`  ${raw}  `);
    await actions.removeAdmin("discord/v2", raw);

    const paths = calls.map((c) => c.path);
    expect(paths).toContain(`/api/admin/prompts/${encoded}`);
    expect(paths).toContain(`/api/admin/prompts/${encoded}/versions`);
    expect(paths).toContain(`/api/admin/settings/${encoded}`);
    expect(paths).toContain(`/api/admin/secrets/${encoded}`);
    expect(paths).toContain(`/api/admin/observability/destinations/${encoded}/test`);
    expect(paths).toContain(`/api/admin/debug/${encoded}`);
    expect(paths).toContain(`/api/admin/admins/${encodeURIComponent("discord/v2")}/${encoded}`);
  });

  it("guards against empty trimmed keys in upsertSecret and lookupDebug before calling apiFetch", async () => {
    const { state, calls, actions } = createHarness(() =>
      Promise.resolve(makeOkResult({ ok: true })),
    );

    await actions.upsertSecret("   ", "val");
    expect(calls).toHaveLength(0);
    expect(state.status).toBe("Secret key is required.");

    await actions.lookupDebug(" \t\n ");
    expect(calls).toHaveLength(0);
    expect(state.status).toBe("Request ID is required.");
  });

  it("separates invalid JSON errors from network failures in updateSetting", async () => {
    const { state, calls, actions } = createHarness(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    );

    await actions.updateSetting("credits.limit", "{bad json");
    expect(calls).toHaveLength(0);
    expect(state.status).toBe("Invalid JSON value for credits.limit.");

    await actions.updateSetting("credits.limit", "{\"amount\":10}");
    expect(calls).toHaveLength(1);
    expect(state.status).toBe("Network error while saving setting credits.limit.");
  });

  it("reports HTTP 403 View As User responses in loadTab and loadPromptDetail", async () => {
    const { state, actions } = createHarness(() =>
      Promise.resolve(
        makeErrorResult(403, "FORBIDDEN", "Admin access required (View As User active)."),
      ),
    );

    await actions.loadTab("secrets");
    expect(state.status).toBe("Admin access required (View As User active).");

    state.status = null;
    await actions.loadPromptDetail("system-default");
    expect(state.status).toBe("Admin access required (View As User active).");
  });

  it("catches network rejections across all admin handlers without throwing", async () => {
    const { state, actions } = createHarness(() =>
      Promise.reject(new TypeError("Network offline")),
    );

    await expect(actions.loadTab("otlp")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while loading OTLP destinations.");

    await expect(actions.loadPromptDetail("intro")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while loading prompt.");

    await expect(actions.publishPrompt("intro", "# md", "chg")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while publishing prompt.");

    await expect(actions.upsertSecret("API_KEY", "secret")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while saving secret.");

    await expect(actions.addOtlp("dest", "https://otel.example", "Bearer x")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while adding destination.");

    await expect(actions.testOtlp("dest_1")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while testing destination.");

    await expect(actions.lookupDebug("req_123")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while looking up debug record.");

    await expect(actions.addAdmin("discord", "42")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while adding admin.");

    await expect(actions.removeAdmin("discord", "42")).resolves.toBeUndefined();
    expect(state.status).toBe("Network error while removing admin.");
    expect(state.removingAdminKey).toBeNull();
  });
});
