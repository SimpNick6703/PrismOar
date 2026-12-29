import { parseRecord } from "../../../shared/runtime-guards.js";
import { apiFetch } from "../../api.js";
import { createAdminTabLoader, type LoadTabOptions } from "./tab-loader.js";
import {
  parseAddedResult,
  parseLast4Result,
  parseOtlpRow,
  parseOtlpTestResult,
  parseRemovedResult,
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

export type { LoadTabOptions } from "./tab-loader.js";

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
  readonly loadTab: (next: AdminTab, options?: LoadTabOptions) => Promise<void>;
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
 * Encodes all dynamic path segments, delegates cached/guarded tab reads to
 * tab-loader.ts, marks audit logs dirty after mutations, and isolates errors.
 */
export function createAdminActions(deps: AdminActionsDeps): AdminActionsController {
  const fetchApi = deps.apiFetchImpl ?? apiFetch;
  let mounted = true;

  const tabLoader = createAdminTabLoader({
    fetchApi,
    isMounted: () => mounted,
    getSelectedSlug: deps.getSelectedSlug,
    setStatus: deps.setStatus,
    setPrompts: deps.setPrompts,
    setSelectedSlug: deps.setSelectedSlug,
    setVersions: deps.setVersions,
    setDraftMd: deps.setDraftMd,
    setSettings: deps.setSettings,
    setSecrets: deps.setSecrets,
    setOtlp: deps.setOtlp,
    setAuditLogs: deps.setAuditLogs,
    setAdmins: deps.setAdmins,
  });

  function setMounted(next: boolean): void {
    mounted = next;
  }

  function dispose(): void {
    mounted = false;
    tabLoader.abortAll();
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
        tabLoader.markDirty("audit");
        void tabLoader.loadPromptDetail(slug);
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
      if (res.ok) {
        tabLoader.markDirty("audit");
        void tabLoader.loadTab("settings", { force: true });
      }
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
        tabLoader.markDirty("audit");
        void tabLoader.loadTab("secrets", { force: true });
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
        tabLoader.markDirty("audit");
        void tabLoader.loadTab("otlp", { force: true });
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
        tabLoader.markDirty("audit");
        void tabLoader.loadTab("admins", { force: true });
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
        tabLoader.markDirty("audit");
        await tabLoader.loadTab("admins", { force: true });
      } else {
        const code = res.envelope?.responseCode;
        deps.setStatus(
          code === "CANNOT_REMOVE_LAST_ADMIN"
            ? "Cannot remove the last remaining admin."
            : (res.envelope?.message ?? `Failed to remove admin (${res.status}).`),
        );
        if (res.status === 404) void tabLoader.loadTab("admins", { force: true });
      }
    } catch {
      if (mounted) deps.setStatus("Network error while removing admin.");
    } finally {
      if (mounted) deps.setRemovingAdminKey(null);
    }
  }

  return {
    loadTab: tabLoader.loadTab,
    loadPromptDetail: tabLoader.loadPromptDetail,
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
