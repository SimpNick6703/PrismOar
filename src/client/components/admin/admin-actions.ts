import { parseRecord } from "../../../shared/runtime-guards.js";
import { apiFetch, isAbortError } from "../../api.js";
import {
  parseAddedResult,
  parseAdminAllowRows,
  parseAuditRows,
  parseLast4Result,
  parseOtlpRow,
  parseOtlpRows,
  parseOtlpTestResult,
  parsePromptDetail,
  parsePromptRows,
  parseRemovedResult,
  parseSecretRows,
  parseSettingRows,
  parseUpdatedResult,
  parseVersionNumberResult,
  type AdminAllowRow,
  type AdminTab,
  type AuditRow,
  type OtlpRow,
  type PromptRow,
  type PromptVersionRow,
  type SecretRow,
  type SettingRow,
} from "./types.js";

type LoadableAdminTab = Exclude<AdminTab, "debug">;

const TAB_LABELS: Readonly<Record<LoadableAdminTab, string>> = {
  prompts: "prompts",
  settings: "settings",
  secrets: "secrets",
  otlp: "OTLP destinations",
  audit: "audit logs",
  admins: "admins",
};

export interface AdminActionsDeps {
  readonly apiFetchImpl?: typeof apiFetch | undefined;
  readonly getSelectedSlug: () => string;
  readonly setStatus: (next: string | null) => void;
  readonly setPrompts: (next: readonly PromptRow[]) => void;
  readonly setSelectedSlug: (next: string) => void;
  readonly setVersions: (next: readonly PromptVersionRow[]) => void;
  readonly setDraftMd: (next: string) => void;
  readonly setChangeSummary: (next: string) => void;
  readonly setSettings: (next: readonly SettingRow[]) => void;
  readonly setSecrets: (next: readonly SecretRow[]) => void;
  readonly setSecretKey: (next: string) => void;
  readonly setSecretVal: (next: string) => void;
  readonly setOtlp: (next: readonly OtlpRow[]) => void;
  readonly setOtlpName: (next: string) => void;
  readonly setOtlpUrl: (next: string) => void;
  readonly setOtlpAuth: (next: string) => void;
  readonly setAuditLogs: (next: readonly AuditRow[]) => void;
  readonly setDebugJson: (next: string | null) => void;
  readonly setAdmins: (next: readonly AdminAllowRow[]) => void;
  readonly setNewAdminId: (next: string) => void;
  readonly setRemovingAdminKey: (next: string | null) => void;
}

export interface AdminActionsController {
  readonly loadTab: (next: AdminTab) => Promise<void>;
  readonly loadPromptDetail: (slug: string) => Promise<void>;
  readonly publishPrompt: (
    slug: string,
    draftMd: string,
    changeSummary: string,
  ) => Promise<void>;
  readonly updateSetting: (key: string, rawJson: string) => Promise<void>;
  readonly upsertSecret: (rawKey: string, value: string) => Promise<void>;
  readonly addOtlp: (name: string, endpointUrl: string, authorization: string) => Promise<void>;
  readonly testOtlp: (id: string) => Promise<void>;
  readonly lookupDebug: (rawDebugId: string) => Promise<void>;
  readonly addAdmin: (provider: string, providerUserId: string) => Promise<void>;
  readonly removeAdmin: (provider: string, providerUserId: string) => Promise<void>;
  readonly setMounted: (next: boolean) => void;
  readonly dispose: () => void;
}

/**
 * Framework-agnostic async action controller for AdminConsole.
 * Encodes all dynamic path segments, guards tab and prompt detail loads with
 * per-target generation tokens and AbortControllers, and isolates network errors.
 */
export function createAdminActions(deps: AdminActionsDeps): AdminActionsController {
  const fetchApi = deps.apiFetchImpl ?? apiFetch;
  let mounted = true;
  let promptDetailSeq = 0;
  let promptDetailController: AbortController | null = null;
  const tabSeqs = new Map<LoadableAdminTab, number>();
  const tabControllers = new Map<LoadableAdminTab, AbortController>();

  function abortAll(): void {
    promptDetailController?.abort();
    promptDetailController = null;
    for (const controller of tabControllers.values()) {
      controller.abort();
    }
    tabControllers.clear();
  }

  function setMounted(next: boolean): void {
    mounted = next;
  }

  function dispose(): void {
    mounted = false;
    abortAll();
  }

  async function loadPromptDetail(slug: string): Promise<void> {
    if (!mounted) return;
    promptDetailController?.abort();
    const controller = new AbortController();
    promptDetailController = controller;
    const token = ++promptDetailSeq;
    deps.setSelectedSlug(slug);

    const isCurrent = (): boolean => mounted && token === promptDetailSeq;

    try {
      const res = await fetchApi(
        `/api/admin/prompts/${encodeURIComponent(slug)}`,
        parsePromptDetail,
        { signal: controller.signal },
      );
      if (!isCurrent()) return;
      if (res.ok && res.envelope?.data) {
        deps.setVersions(res.envelope.data.versions);
        deps.setDraftMd(res.envelope.data.versions[0]?.content_md ?? "");
      } else {
        deps.setStatus(res.envelope?.message ?? `Failed to load prompt (${res.status}).`);
      }
    } catch (err: unknown) {
      if (isAbortError(err, controller.signal) || !isCurrent()) return;
      deps.setStatus("Network error while loading prompt.");
    } finally {
      if (promptDetailController === controller) {
        promptDetailController = null;
      }
    }
  }

  async function loadTab(next: AdminTab): Promise<void> {
    if (!mounted || next === "debug") return;

    tabControllers.get(next)?.abort();
    const controller = new AbortController();
    tabControllers.set(next, controller);
    const token = (tabSeqs.get(next) ?? 0) + 1;
    tabSeqs.set(next, token);

    const isCurrent = (): boolean => mounted && tabSeqs.get(next) === token;
    const label = TAB_LABELS[next];
    const init: RequestInit = { signal: controller.signal };

    async function fetchAndApply<TData>(
      path: string,
      parser: (value: unknown) => TData | null,
      apply: (data: TData) => void,
    ): Promise<void> {
      const res = await fetchApi(path, parser, init);
      if (!isCurrent()) return;
      if (res.ok && res.envelope?.data) {
        apply(res.envelope.data);
      } else {
        deps.setStatus(res.envelope?.message ?? `Failed to load ${label} (${res.status}).`);
      }
    }

    try {
      if (next === "prompts") {
        await fetchAndApply("/api/admin/prompts", parsePromptRows, (rows) => {
          deps.setPrompts(rows);
          const firstSlug = deps.getSelectedSlug() || rows[0]?.slug || "";
          if (firstSlug.length > 0) void loadPromptDetail(firstSlug);
        });
      } else if (next === "settings") {
        await fetchAndApply("/api/admin/settings", parseSettingRows, deps.setSettings);
      } else if (next === "secrets") {
        await fetchAndApply("/api/admin/secrets", parseSecretRows, deps.setSecrets);
      } else if (next === "otlp") {
        await fetchAndApply("/api/admin/observability/destinations", parseOtlpRows, deps.setOtlp);
      } else if (next === "audit") {
        await fetchAndApply("/api/admin/audit-logs", parseAuditRows, deps.setAuditLogs);
      } else if (next === "admins") {
        await fetchAndApply("/api/admin/admins", parseAdminAllowRows, deps.setAdmins);
      }
    } catch (err: unknown) {
      if (isAbortError(err, controller.signal) || !isCurrent()) return;
      deps.setStatus(`Network error while loading ${label}.`);
    } finally {
      if (tabControllers.get(next) === controller) {
        tabControllers.delete(next);
      }
    }
  }

  async function publishPrompt(slug: string, draftMd: string, changeSummary: string): Promise<void> {
    if (slug.length === 0) return;
    try {
      const res = await fetchApi(
        `/api/admin/prompts/${encodeURIComponent(slug)}/versions`,
        parseVersionNumberResult,
        { method: "POST", body: JSON.stringify({ contentMd: draftMd, changeSummary, publish: true }) },
      );
      if (!mounted) return;
      if (res.ok && res.envelope?.data) {
        deps.setChangeSummary("");
        deps.setStatus(`Published v${res.envelope.data.versionNumber} of ${slug}.`);
        void loadPromptDetail(slug);
      } else {
        deps.setStatus(res.envelope?.message ?? "Failed to publish prompt.");
      }
    } catch {
      if (mounted) deps.setStatus("Network error while publishing prompt.");
    }
  }

  async function updateSetting(key: string, rawJson: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      deps.setStatus(`Invalid JSON value for ${key}.`);
      return;
    }

    try {
      const res = await fetchApi(`/api/admin/settings/${encodeURIComponent(key)}`, parseUpdatedResult, {
        method: "PATCH",
        body: JSON.stringify({ value: parsed }),
      });
      if (!mounted) return;
      deps.setStatus(res.ok ? `Saved setting ${key}.` : (res.envelope?.message ?? "Failed."));
      if (res.ok) void loadTab("settings");
    } catch {
      if (mounted) deps.setStatus(`Network error while saving setting ${key}.`);
    }
  }

  async function upsertSecret(rawKey: string, value: string): Promise<void> {
    const trimmedKey = rawKey.trim();
    if (trimmedKey.length === 0) {
      deps.setStatus("Secret key is required.");
      return;
    }
    try {
      const res = await fetchApi(`/api/admin/secrets/${encodeURIComponent(trimmedKey)}`, parseLast4Result, {
        method: "PUT",
        body: JSON.stringify({ value }),
      });
      if (!mounted) return;
      if (res.ok) {
        deps.setSecretKey("");
        deps.setSecretVal("");
        deps.setStatus("Secret saved (write-only).");
        void loadTab("secrets");
      } else {
        deps.setStatus(res.envelope?.message ?? "Failed to save secret.");
      }
    } catch {
      if (mounted) deps.setStatus("Network error while saving secret.");
    }
  }

  async function addOtlp(name: string, endpointUrl: string, authorization: string): Promise<void> {
    try {
      const res = await fetchApi("/api/admin/observability/destinations", parseOtlpRow, {
        method: "POST",
        body: JSON.stringify({ name, endpointUrl, authorization, enabled: true }),
      });
      if (!mounted) return;
      if (res.ok) {
        deps.setOtlpName("");
        deps.setOtlpUrl("");
        deps.setOtlpAuth("");
        deps.setStatus("OTLP destination added.");
        void loadTab("otlp");
      } else {
        deps.setStatus(res.envelope?.message ?? "Failed to add destination.");
      }
    } catch {
      if (mounted) deps.setStatus("Network error while adding destination.");
    }
  }

  async function testOtlp(id: string): Promise<void> {
    try {
      const res = await fetchApi(
        `/api/admin/observability/destinations/${encodeURIComponent(id)}/test`,
        parseOtlpTestResult,
        { method: "POST" },
      );
      if (!mounted) return;
      deps.setStatus(
        res.envelope?.data?.ok
          ? "Test span delivered."
          : (res.envelope?.data?.error ?? res.envelope?.message ?? "Test failed."),
      );
    } catch {
      if (mounted) deps.setStatus("Network error while testing destination.");
    }
  }

  async function lookupDebug(rawDebugId: string): Promise<void> {
    const trimmedId = rawDebugId.trim();
    if (trimmedId.length === 0) {
      deps.setStatus("Request ID is required.");
      return;
    }
    try {
      const res = await fetchApi(`/api/admin/debug/${encodeURIComponent(trimmedId)}`, parseRecord);
      if (!mounted) return;
      deps.setDebugJson(
        res.ok && res.envelope?.data
          ? JSON.stringify(res.envelope.data, null, 2)
          : (res.envelope?.message ?? "Not found."),
      );
    } catch {
      if (mounted) deps.setStatus("Network error while looking up debug record.");
    }
  }

  async function addAdmin(provider: string, providerUserId: string): Promise<void> {
    try {
      const res = await fetchApi("/api/admin/admins", parseAddedResult, {
        method: "POST",
        body: JSON.stringify({ provider, providerUserId }),
      });
      if (!mounted) return;
      if (res.ok) {
        deps.setNewAdminId("");
        deps.setStatus("Admin added.");
        void loadTab("admins");
        void loadTab("audit");
      } else {
        deps.setStatus(res.envelope?.message ?? "Failed to add admin.");
      }
    } catch {
      if (mounted) deps.setStatus("Network error while adding admin.");
    }
  }

  async function removeAdmin(provider: string, providerUserId: string): Promise<void> {
    const entryKey = `${provider}:${providerUserId}`;
    deps.setRemovingAdminKey(entryKey);
    try {
      const res = await fetchApi(
        `/api/admin/admins/${encodeURIComponent(provider)}/${encodeURIComponent(providerUserId)}`,
        parseRemovedResult,
        { method: "DELETE" },
      );
      if (!mounted) return;
      if (res.ok && res.envelope?.data?.removed === true) {
        deps.setStatus(`Removed admin ${entryKey}.`);
        await Promise.all([loadTab("admins"), loadTab("audit")]);
      } else {
        const code = res.envelope?.responseCode;
        deps.setStatus(
          code === "CANNOT_REMOVE_LAST_ADMIN"
            ? "Cannot remove the last remaining admin."
            : (res.envelope?.message ?? `Failed to remove admin (${res.status}).`),
        );
        if (res.status === 404) void loadTab("admins");
      }
    } catch {
      if (mounted) deps.setStatus("Network error while removing admin.");
    } finally {
      if (mounted) deps.setRemovingAdminKey(null);
    }
  }

  return {
    loadTab,
    loadPromptDetail,
    publishPrompt,
    updateSetting,
    upsertSecret,
    addOtlp,
    testOtlp,
    lookupDebug,
    addAdmin,
    removeAdmin,
    setMounted,
    dispose,
  };
}
