import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { parseRecord } from "../../shared/runtime-guards.js";
import { apiFetch } from "../api.js";
import type { AuthProviderInfo } from "./AuthPopover.js";
import { AdminsTab } from "./admin/AdminsTab.js";
import { AuditDebugTab } from "./admin/AuditDebugTab.js";
import { ObservabilityTab } from "./admin/ObservabilityTab.js";
import { PromptsTab } from "./admin/PromptsTab.js";
import { SettingsSecretsTab } from "./admin/SettingsSecretsTab.js";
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
} from "./admin/types.js";

export interface AdminConsoleProps {
  readonly providers?: readonly AuthProviderInfo[];
  readonly onOpenDiffViewer?: () => void;
}

/**
 * Admin Console wired to server-protected /api/admin/* endpoints.
 * Automatically receives 403 when previewing in "View As User" mode.
 */
export function AdminConsole({
  providers = [],
  onOpenDiffViewer,
}: AdminConsoleProps = {}): ReactElement {
  const [tab, setTab] = useState<AdminTab>("prompts");
  const [status, setStatus] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<readonly PromptRow[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string>("");
  const [versions, setVersions] = useState<readonly PromptVersionRow[]>([]);
  const [draftMd, setDraftMd] = useState<string>("");
  const [changeSummary, setChangeSummary] = useState<string>("");
  const [settings, setSettings] = useState<readonly SettingRow[]>([]);
  const [secrets, setSecrets] = useState<readonly SecretRow[]>([]);
  const [secretKey, setSecretKey] = useState("");
  const [secretVal, setSecretVal] = useState("");
  const [otlp, setOtlp] = useState<readonly OtlpRow[]>([]);
  const [otlpName, setOtlpName] = useState("");
  const [otlpUrl, setOtlpUrl] = useState("");
  const [otlpAuth, setOtlpAuth] = useState("");
  const [auditLogs, setAuditLogs] = useState<readonly AuditRow[]>([]);
  const [debugId, setDebugId] = useState("");
  const [debugJson, setDebugJson] = useState<string | null>(null);
  const [admins, setAdmins] = useState<readonly AdminAllowRow[]>([]);
  const [newAdminProv, setNewAdminProv] = useState<string>(
    () => providers[0]?.id ?? "discord",
  );
  const [newAdminId, setNewAdminId] = useState("");
  const [removingAdminKey, setRemovingAdminKey] = useState<string | null>(null);

  useEffect(() => {
    const first = providers[0];
    if (first !== undefined && !providers.some((p) => p.id === newAdminProv)) {
      setNewAdminProv(first.id);
    }
  }, [providers, newAdminProv]);

  async function loadTab(next: AdminTab): Promise<void> {
    if (next === "prompts") {
      const res = await apiFetch("/api/admin/prompts", parsePromptRows);
      if (res.ok && res.envelope?.data) {
        setPrompts(res.envelope.data);
        const firstSlug = selectedSlug || res.envelope.data[0]?.slug || "";
        if (firstSlug.length > 0) void loadPromptDetail(firstSlug);
      }
    } else if (next === "settings") {
      const res = await apiFetch("/api/admin/settings", parseSettingRows);
      if (res.ok && res.envelope?.data) setSettings(res.envelope.data);
    } else if (next === "secrets") {
      const res = await apiFetch("/api/admin/secrets", parseSecretRows);
      if (res.ok && res.envelope?.data) setSecrets(res.envelope.data);
    } else if (next === "otlp") {
      const res = await apiFetch("/api/admin/observability/destinations", parseOtlpRows);
      if (res.ok && res.envelope?.data) setOtlp(res.envelope.data);
    } else if (next === "audit") {
      const res = await apiFetch("/api/admin/audit-logs", parseAuditRows);
      if (res.ok && res.envelope?.data) setAuditLogs(res.envelope.data);
    } else if (next === "admins") {
      const res = await apiFetch("/api/admin/admins", parseAdminAllowRows);
      if (res.ok && res.envelope?.data) setAdmins(res.envelope.data);
    }
  }

  async function loadPromptDetail(slug: string): Promise<void> {
    setSelectedSlug(slug);
    const res = await apiFetch(`/api/admin/prompts/${slug}`, parsePromptDetail);
    if (res.ok && res.envelope?.data) {
      setVersions(res.envelope.data.versions);
      setDraftMd(res.envelope.data.versions[0]?.content_md ?? "");
    }
  }

  useEffect(() => {
    void loadTab(tab);
  }, [tab]);

  async function handlePublishPrompt(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (selectedSlug.length === 0) return;
    const res = await apiFetch(
      `/api/admin/prompts/${selectedSlug}/versions`,
      parseVersionNumberResult,
      {
        method: "POST",
        body: JSON.stringify({ contentMd: draftMd, changeSummary, publish: true }),
      },
    );
    if (res.ok && res.envelope?.data) {
      setChangeSummary("");
      setStatus(`Published v${res.envelope.data.versionNumber} of ${selectedSlug}.`);
      void loadPromptDetail(selectedSlug);
    } else {
      setStatus(res.envelope?.message ?? "Failed to publish prompt.");
    }
  }

  async function handleUpdateSetting(key: string, rawJson: string): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(rawJson);
      const res = await apiFetch(`/api/admin/settings/${key}`, parseUpdatedResult, {
        method: "PATCH",
        body: JSON.stringify({ value: parsed }),
      });
      setStatus(res.ok ? `Saved setting ${key}.` : (res.envelope?.message ?? "Failed."));
      if (res.ok) void loadTab("settings");
    } catch {
      setStatus(`Invalid JSON value for ${key}.`);
    }
  }

  async function handleUpsertSecret(e: FormEvent): Promise<void> {
    e.preventDefault();
    const res = await apiFetch(`/api/admin/secrets/${secretKey.trim()}`, parseLast4Result, {
      method: "PUT",
      body: JSON.stringify({ value: secretVal }),
    });
    if (res.ok) {
      setSecretKey("");
      setSecretVal("");
      setStatus("Secret saved (write-only).");
      void loadTab("secrets");
    } else {
      setStatus(res.envelope?.message ?? "Failed to save secret.");
    }
  }

  async function handleAddOtlp(e: FormEvent): Promise<void> {
    e.preventDefault();
    const res = await apiFetch("/api/admin/observability/destinations", parseOtlpRow, {
      method: "POST",
      body: JSON.stringify({
        name: otlpName,
        endpointUrl: otlpUrl,
        authorization: otlpAuth,
        enabled: true,
      }),
    });
    if (res.ok) {
      setOtlpName("");
      setOtlpUrl("");
      setOtlpAuth("");
      setStatus("OTLP destination added.");
      void loadTab("otlp");
    } else {
      setStatus(res.envelope?.message ?? "Failed to add destination.");
    }
  }

  async function handleTestOtlp(id: string): Promise<void> {
    const res = await apiFetch(
      `/api/admin/observability/destinations/${id}/test`,
      parseOtlpTestResult,
      { method: "POST" },
    );
    setStatus(res.envelope?.data?.ok ? "Test span delivered." : (res.envelope?.data?.error ?? "Test failed."));
  }

  async function handleLookupDebug(e: FormEvent): Promise<void> {
    e.preventDefault();
    const res = await apiFetch(`/api/admin/debug/${debugId.trim()}`, parseRecord);
    setDebugJson(
      res.ok && res.envelope?.data ? JSON.stringify(res.envelope.data, null, 2) : (res.envelope?.message ?? "Not found."),
    );
  }

  async function handleAddAdmin(e: FormEvent): Promise<void> {
    e.preventDefault();
    const res = await apiFetch("/api/admin/admins", parseAddedResult, {
      method: "POST",
      body: JSON.stringify({ provider: newAdminProv, providerUserId: newAdminId }),
    });
    if (res.ok) {
      setNewAdminId("");
      setStatus("Admin added.");
      void loadTab("admins");
      void loadTab("audit");
    } else {
      setStatus(res.envelope?.message ?? "Failed to add admin.");
    }
  }

  async function handleRemoveAdmin(provider: string, providerUserId: string): Promise<void> {
    const entryKey = `${provider}:${providerUserId}`;
    setRemovingAdminKey(entryKey);
    try {
      const res = await apiFetch(
        `/api/admin/admins/${encodeURIComponent(provider)}/${encodeURIComponent(providerUserId)}`,
        parseRemovedResult,
        { method: "DELETE" },
      );
      if (res.ok && res.envelope?.data?.removed === true) {
        setStatus(`Removed admin ${entryKey}.`);
        await Promise.all([loadTab("admins"), loadTab("audit")]);
      } else {
        const code = res.envelope?.responseCode;
        setStatus(
          code === "CANNOT_REMOVE_LAST_ADMIN"
            ? "Cannot remove the last remaining admin."
            : (res.envelope?.message ?? `Failed to remove admin (${res.status}).`),
        );
        if (res.status === 404) {
          void loadTab("admins");
        }
      }
    } catch {
      setStatus("Network error while removing admin.");
    } finally {
      setRemovingAdminKey(null);
    }
  }

  return (
    <section>
      <div className="section-title">
        <h1>Admin Console</h1>
        <span className="starter-meta" role="status" aria-live="polite">
          {status ?? ""}
        </span>
      </div>

      <div className="hero-actions admin-tab-bar">
        {(
          [
            ["prompts", "Prompts"],
            ["settings", "Settings"],
            ["secrets", "Secrets"],
            ["otlp", "OTLP"],
            ["audit", "Audit Logs"],
            ["debug", "Debug"],
            ["admins", "Admins"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`btn btn-sm${tab === id ? " btn-primary" : ""}`}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "prompts" && (
        <PromptsTab
          prompts={prompts}
          selectedSlug={selectedSlug}
          versions={versions}
          draftMd={draftMd}
          changeSummary={changeSummary}
          onSelectPrompt={(slug) => void loadPromptDetail(slug)}
          onDraftChange={setDraftMd}
          onChangeSummaryChange={setChangeSummary}
          onPublish={(e) => void handlePublishPrompt(e)}
          {...(onOpenDiffViewer !== undefined ? { onOpenDiffViewer } : {})}
        />
      )}

      {(tab === "settings" || tab === "secrets") && (
        <SettingsSecretsTab
          mode={tab}
          settings={settings}
          secrets={secrets}
          secretKey={secretKey}
          secretVal={secretVal}
          onUpdateSetting={(key, rawJson) => void handleUpdateSetting(key, rawJson)}
          onSecretKeyChange={setSecretKey}
          onSecretValChange={setSecretVal}
          onUpsertSecret={(e) => void handleUpsertSecret(e)}
        />
      )}

      {tab === "otlp" && (
        <ObservabilityTab
          destinations={otlp}
          name={otlpName}
          url={otlpUrl}
          auth={otlpAuth}
          onNameChange={setOtlpName}
          onUrlChange={setOtlpUrl}
          onAuthChange={setOtlpAuth}
          onAdd={(e) => void handleAddOtlp(e)}
          onTest={(id) => void handleTestOtlp(id)}
        />
      )}

      {(tab === "audit" || tab === "debug") && (
        <AuditDebugTab
          mode={tab}
          auditLogs={auditLogs}
          debugId={debugId}
          debugJson={debugJson}
          onDebugIdChange={setDebugId}
          onLookupDebug={(e) => void handleLookupDebug(e)}
        />
      )}

      {tab === "admins" && (
        <AdminsTab
          admins={admins}
          provider={newAdminProv}
          providerUserId={newAdminId}
          removingKey={removingAdminKey}
          configuredProviders={providers}
          onProviderChange={setNewAdminProv}
          onProviderUserIdChange={setNewAdminId}
          onAddAdmin={(e) => void handleAddAdmin(e)}
          onRemoveAdmin={(prov, id) => void handleRemoveAdmin(prov, id)}
        />
      )}
    </section>
  );
}
