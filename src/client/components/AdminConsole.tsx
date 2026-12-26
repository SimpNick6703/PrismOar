import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { apiFetch } from "../api.js";
import { AdminsTab } from "./admin/AdminsTab.js";
import { AuditDebugTab } from "./admin/AuditDebugTab.js";
import { ObservabilityTab } from "./admin/ObservabilityTab.js";
import { PromptsTab } from "./admin/PromptsTab.js";
import { SettingsSecretsTab } from "./admin/SettingsSecretsTab.js";
import type {
  AdminAllowRow,
  AdminTab,
  AuditRow,
  OtlpRow,
  PromptRow,
  PromptVersionRow,
  SecretRow,
  SettingRow,
} from "./admin/types.js";

const ADMIN_TABS: ReadonlyArray<readonly [AdminTab, string]> = [
  ["prompts", "Prompts"],
  ["settings", "Settings"],
  ["secrets", "Secrets"],
  ["otlp", "OTLP"],
  ["audit", "Audit Logs"],
  ["debug", "Debug"],
  ["admins", "Admins"],
];

/**
 * Admin Console wired to server-protected /api/admin/* endpoints.
 * Automatically receives 403 when previewing in "View As User" mode.
 */
export function AdminConsole(): ReactElement {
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
  const [newAdminProv, setNewAdminProv] = useState("discord");
  const [newAdminId, setNewAdminId] = useState("");

  async function loadPromptDetail(slug: string): Promise<void> {
    setSelectedSlug(slug);
    const res = await apiFetch<{ prompt: PromptRow; versions: readonly PromptVersionRow[] }>(
      `/api/admin/prompts/${slug}`,
    );
    if (res.ok && res.envelope?.data) {
      setVersions(res.envelope.data.versions);
      setDraftMd(res.envelope.data.versions[0]?.content_md ?? "");
    }
  }

  async function loadTab(next: AdminTab): Promise<void> {
    if (next === "prompts") {
      const res = await apiFetch<readonly PromptRow[]>("/api/admin/prompts");
      if (res.ok && res.envelope?.data) {
        setPrompts(res.envelope.data);
        const firstSlug = selectedSlug || res.envelope.data[0]?.slug || "";
        if (firstSlug.length > 0) void loadPromptDetail(firstSlug);
      }
    } else if (next === "settings") {
      const res = await apiFetch<readonly SettingRow[]>("/api/admin/settings");
      if (res.ok && res.envelope?.data) setSettings(res.envelope.data);
    } else if (next === "secrets") {
      const res = await apiFetch<readonly SecretRow[]>("/api/admin/secrets");
      if (res.ok && res.envelope?.data) setSecrets(res.envelope.data);
    } else if (next === "otlp") {
      const res = await apiFetch<readonly OtlpRow[]>("/api/admin/observability/destinations");
      if (res.ok && res.envelope?.data) setOtlp(res.envelope.data);
    } else if (next === "audit") {
      const res = await apiFetch<readonly AuditRow[]>("/api/admin/audit-logs");
      if (res.ok && res.envelope?.data) setAuditLogs(res.envelope.data);
    } else if (next === "admins") {
      const res = await apiFetch<readonly AdminAllowRow[]>("/api/admin/admins");
      if (res.ok && res.envelope?.data) setAdmins(res.envelope.data);
    }
  }

  useEffect(() => {
    void loadTab(tab);
  }, [tab]);

  async function handlePublishPrompt(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (selectedSlug.length === 0) return;
    const res = await apiFetch<{ versionNumber: number }>(
      `/api/admin/prompts/${selectedSlug}/versions`,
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
      const res = await apiFetch<{ updated: boolean }>(`/api/admin/settings/${key}`, {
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
    const res = await apiFetch<{ last4: string }>(`/api/admin/secrets/${secretKey.trim()}`, {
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
    const res = await apiFetch<OtlpRow>("/api/admin/observability/destinations", {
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
    const res = await apiFetch<{ ok: boolean; error?: string }>(
      `/api/admin/observability/destinations/${id}/test`,
      { method: "POST" },
    );
    setStatus(res.envelope?.data?.ok ? "Test span delivered." : (res.envelope?.data?.error ?? "Test failed."));
  }

  async function handleLookupDebug(e: FormEvent): Promise<void> {
    e.preventDefault();
    const res = await apiFetch<Record<string, unknown>>(`/api/admin/debug/${debugId.trim()}`);
    setDebugJson(
      res.ok && res.envelope?.data ? JSON.stringify(res.envelope.data, null, 2) : (res.envelope?.message ?? "Not found."),
    );
  }

  async function handleAddAdmin(e: FormEvent): Promise<void> {
    e.preventDefault();
    const res = await apiFetch<{ added: boolean }>("/api/admin/admins", {
      method: "POST",
      body: JSON.stringify({ provider: newAdminProv, providerUserId: newAdminId }),
    });
    if (res.ok) {
      setNewAdminId("");
      setStatus("Admin added.");
      void loadTab("admins");
    } else {
      setStatus(res.envelope?.message ?? "Failed to add admin.");
    }
  }

  return (
    <section>
      <div className="section-title">
        <h2>Admin Console</h2>
        {status !== null && <span className="starter-meta">{status}</span>}
      </div>

      <div className="hero-actions" style={{ marginBottom: "14px" }}>
        {ADMIN_TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`btn btn-sm${tab === id ? " btn-primary" : ""}`}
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
          onChangeDraftMd={setDraftMd}
          onChangeSummary={setChangeSummary}
          onPublish={(e) => void handlePublishPrompt(e)}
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
          onChangeSecretKey={setSecretKey}
          onChangeSecretVal={setSecretVal}
          onUpsertSecret={(e) => void handleUpsertSecret(e)}
        />
      )}

      {tab === "otlp" && (
        <ObservabilityTab
          destinations={otlp}
          otlpName={otlpName}
          otlpUrl={otlpUrl}
          otlpAuth={otlpAuth}
          onChangeName={setOtlpName}
          onChangeUrl={setOtlpUrl}
          onChangeAuth={setOtlpAuth}
          onAddDestination={(e) => void handleAddOtlp(e)}
          onTestDestination={(id) => void handleTestOtlp(id)}
        />
      )}

      {(tab === "audit" || tab === "debug") && (
        <AuditDebugTab
          mode={tab}
          auditLogs={auditLogs}
          debugId={debugId}
          debugJson={debugJson}
          onChangeDebugId={setDebugId}
          onLookupDebug={(e) => void handleLookupDebug(e)}
        />
      )}

      {tab === "admins" && (
        <AdminsTab
          admins={admins}
          newAdminProv={newAdminProv}
          newAdminId={newAdminId}
          onChangeProvider={setNewAdminProv}
          onChangeProviderUserId={setNewAdminId}
          onAddAdmin={(e) => void handleAddAdmin(e)}
        />
      )}
    </section>
  );
}
