import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { formatLocalDateTime } from "../../shared/format-time.js";
import { computeSplitDiff } from "../../shared/line-diff.js";
import {
  isNullableString,
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../shared/runtime-guards.js";
import { apiFetch } from "../api.js";
import { FormField } from "./FormField.js";

type AdminTab = "prompts" | "settings" | "secrets" | "otlp" | "audit" | "debug" | "admins";

interface PromptRow {
  readonly slug: string;
  readonly title: string;
  readonly active_version_id: string | null;
}

interface PromptVersionRow {
  readonly id: string;
  readonly version_number: number;
  readonly content_md: string;
  readonly status: string;
  readonly created_at: number;
}

interface SettingRow {
  readonly key: string;
  readonly value_json: string;
  readonly description: string | null;
}

interface SecretRow {
  readonly key: string;
  readonly last4: string | null;
  readonly protected: boolean;
}

interface OtlpRow {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly endpointUrl: string;
  readonly authHeaderName: string;
  readonly hasAuth: boolean;
}

interface AuditRow {
  readonly id: string;
  readonly actorDisplay: string;
  readonly action: string;
  readonly summary: string;
  readonly requestId: string | null;
  readonly createdAt: number;
}

interface AdminAllowRow {
  readonly provider: string;
  readonly provider_user_id: string;
  readonly note: string | null;
}

function parsePromptRow(value: unknown): PromptRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const slug = parseString(rec["slug"]);
  const title = parseString(rec["title"]);
  const activeVersionId = rec["active_version_id"];
  if (slug === null || title === null || !isNullableString(activeVersionId)) return null;
  return { slug, title, active_version_id: activeVersionId };
}

const parsePromptRows = parseArray(parsePromptRow);

function parsePromptVersionRow(value: unknown): PromptVersionRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const versionNumber = parseFiniteNumber(rec["version_number"]);
  const contentMd = parseString(rec["content_md"]);
  const status = parseString(rec["status"]);
  const createdAt = parseFiniteNumber(rec["created_at"]);
  if (
    id === null ||
    versionNumber === null ||
    contentMd === null ||
    status === null ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id,
    version_number: versionNumber,
    content_md: contentMd,
    status,
    created_at: createdAt,
  };
}

const parsePromptVersionRows = parseArray(parsePromptVersionRow);

function parsePromptDetail(
  value: unknown,
): { readonly prompt: PromptRow; readonly versions: readonly PromptVersionRow[] } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const prompt = parsePromptRow(rec["prompt"]);
  const versions = parsePromptVersionRows(rec["versions"]);
  if (prompt === null || versions === null) return null;
  return { prompt, versions };
}

function parseSettingRow(value: unknown): SettingRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const key = parseString(rec["key"]);
  const valueJson = parseString(rec["value_json"]);
  const description = rec["description"];
  if (key === null || valueJson === null || !isNullableString(description)) return null;
  return { key, value_json: valueJson, description };
}

const parseSettingRows = parseArray(parseSettingRow);

function parseSecretRow(value: unknown): SecretRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const key = parseString(rec["key"]);
  const last4 = rec["last4"];
  const isProtected = parseBoolean(rec["protected"]);
  if (key === null || !isNullableString(last4) || isProtected === null) return null;
  return { key, last4, protected: isProtected };
}

const parseSecretRows = parseArray(parseSecretRow);

function parseOtlpRow(value: unknown): OtlpRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const name = parseString(rec["name"]);
  const enabled = parseBoolean(rec["enabled"]);
  const endpointUrl = parseString(rec["endpointUrl"]);
  const authHeaderName = parseString(rec["authHeaderName"]);
  const hasAuth = parseBoolean(rec["hasAuth"]);
  if (
    id === null ||
    name === null ||
    enabled === null ||
    endpointUrl === null ||
    authHeaderName === null ||
    hasAuth === null
  ) {
    return null;
  }
  return { id, name, enabled, endpointUrl, authHeaderName, hasAuth };
}

const parseOtlpRows = parseArray(parseOtlpRow);

function parseAuditRow(value: unknown): AuditRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const actorDisplay = parseString(rec["actorDisplay"]);
  const action = parseString(rec["action"]);
  const summary = parseString(rec["summary"]);
  const requestId = rec["requestId"];
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (
    id === null ||
    actorDisplay === null ||
    action === null ||
    summary === null ||
    !isNullableString(requestId) ||
    createdAt === null
  ) {
    return null;
  }
  return { id, actorDisplay, action, summary, requestId, createdAt };
}

const parseAuditRows = parseArray(parseAuditRow);

function parseAdminAllowRow(value: unknown): AdminAllowRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseString(rec["provider"]);
  const providerUserId = parseString(rec["provider_user_id"]);
  const note = rec["note"];
  if (provider === null || providerUserId === null || !isNullableString(note)) return null;
  return { provider, provider_user_id: providerUserId, note };
}

const parseAdminAllowRows = parseArray(parseAdminAllowRow);

function parseVersionNumberResult(value: unknown): { readonly versionNumber: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const versionNumber = parseFiniteNumber(rec["versionNumber"]);
  if (versionNumber === null) return null;
  return { versionNumber };
}

function parseUpdatedResult(value: unknown): { readonly updated: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const updated = parseBoolean(rec["updated"]);
  if (updated === null) return null;
  return { updated };
}

function parseLast4Result(value: unknown): { readonly last4: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const last4 = parseString(rec["last4"]);
  if (last4 === null) return null;
  return { last4 };
}

function parseOtlpTestResult(value: unknown): { readonly ok: boolean; readonly error?: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ok = parseBoolean(rec["ok"]);
  if (ok === null) return null;
  const rawError = rec["error"];
  if (rawError === undefined) {
    return { ok };
  }
  const error = parseString(rawError);
  if (error === null) return null;
  return { ok, error };
}

function parseAddedResult(value: unknown): { readonly added: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const added = parseBoolean(rec["added"]);
  if (added === null) return null;
  return { added };
}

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
    } else {
      setStatus(res.envelope?.message ?? "Failed to add admin.");
    }
  }

  const latestContent = versions[0]?.content_md ?? "";
  const diffResult = computeSplitDiff(latestContent, draftMd, {
    hideUnchanged: true,
    contextLines: 1,
  });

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
        <div className="workspace-grid">
          <div className="panel">
            <div className="panel-head">
              <strong>Prompts</strong>
            </div>
            <div className="panel-body">
              {prompts.map((p) => (
                <button
                  key={p.slug}
                  type="button"
                  className={`file-tab${selectedSlug === p.slug ? " active" : ""}`}
                  aria-current={selectedSlug === p.slug ? "true" : undefined}
                  onClick={() => void loadPromptDetail(p.slug)}
                >
                  <span>{p.slug}</span>
                  <span>{p.title}</span>
                </button>
              ))}
            </div>
          </div>
          <form className="panel" onSubmit={(e) => void handlePublishPrompt(e)}>
            <div className="panel-head">
              <strong>{selectedSlug || "Select prompt"}</strong>
              <span className="tile-tag">v{versions[0]?.version_number ?? 0}</span>
            </div>
            <div className="panel-body">
              <FormField label="Prompt template markdown">
                {({ id }) => (
                  <textarea
                    id={id}
                    className="text-area"
                    value={draftMd}
                    onChange={(e) => setDraftMd(e.target.value)}
                    rows={8}
                  />
                )}
              </FormField>
              <FormField label="Change summary">
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    value={changeSummary}
                    onChange={(e) => setChangeSummary(e.target.value)}
                    placeholder="Change summary..."
                  />
                )}
              </FormField>
              <button type="submit" className="btn btn-sm btn-primary">
                Publish New Version
              </button>
              {draftMd !== latestContent && (
                <pre className="file-preview">
                  {diffResult.rows
                    .filter((r) => r.kind !== "equal" && r.kind !== "collapsed")
                    .slice(0, 20)
                    .map((r) =>
                      r.kind === "add"
                        ? `+ ${r.rightText}`
                        : r.kind === "remove"
                          ? `- ${r.leftText}`
                          : `~ ${r.leftText} -> ${r.rightText}`,
                    )
                    .join("\n")}
                </pre>
              )}
            </div>
          </form>
        </div>
      )}

      {tab === "settings" && (
        <div className="panel">
          <div className="panel-body">
            {settings.map((s) => (
              <div key={s.key} className="list-row">
                <div>
                  <code>{s.key}</code>
                  <div className="starter-meta">{s.description ?? ""}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    const nextVal = window.prompt(`JSON value for ${s.key}`, s.value_json);
                    if (nextVal !== null) void handleUpdateSetting(s.key, nextVal);
                  }}
                >
                  Edit ({s.value_json})
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "secrets" && (
        <div className="panel">
          <form className="panel-body" onSubmit={(e) => void handleUpsertSecret(e)}>
            <div className="compose-row">
              <FormField label="Secret key">
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    placeholder="Secret key"
                    value={secretKey}
                    onChange={(e) => setSecretKey(e.target.value)}
                  />
                )}
              </FormField>
              <FormField label="Secret value">
                {({ id }) => (
                  <input
                    id={id}
                    type="password"
                    className="text-input"
                    placeholder="Secret value (write-only)"
                    value={secretVal}
                    onChange={(e) => setSecretVal(e.target.value)}
                  />
                )}
              </FormField>
              <button type="submit" className="btn btn-sm btn-primary">
                Save
              </button>
            </div>
            {secrets.map((sec) => (
              <div key={sec.key} className="list-row">
                <span>
                  <code>{sec.key}</code> · hint: {sec.last4 ? `****${sec.last4}` : "(set)"}
                </span>
                <span className="tile-tag">{sec.protected ? "protected" : "editable"}</span>
              </div>
            ))}
          </form>
        </div>
      )}

      {tab === "otlp" && (
        <div className="panel">
          <form className="panel-body" onSubmit={(e) => void handleAddOtlp(e)}>
            <FormField label="Destination name">
              {({ id }) => (
                <input
                  id={id}
                  type="text"
                  className="text-input"
                  placeholder="Destination name"
                  value={otlpName}
                  onChange={(e) => setOtlpName(e.target.value)}
                />
              )}
            </FormField>
            <FormField label="OTLP endpoint URL">
              {({ id }) => (
                <input
                  id={id}
                  type="url"
                  className="text-input"
                  placeholder="https://otlp.example.com/v1/traces"
                  value={otlpUrl}
                  onChange={(e) => setOtlpUrl(e.target.value)}
                />
              )}
            </FormField>
            <FormField label="Authorization header">
              {({ id }) => (
                <input
                  id={id}
                  type="password"
                  className="text-input"
                  placeholder="Authorization header value (write-only)"
                  value={otlpAuth}
                  onChange={(e) => setOtlpAuth(e.target.value)}
                />
              )}
            </FormField>
            <button type="submit" className="btn btn-sm btn-primary">
              Add OTLP Destination
            </button>
            {otlp.map((d) => (
              <div key={d.id} className="list-row">
                <span>
                  <strong>{d.name}</strong> · <code>{d.endpointUrl}</code> ·{" "}
                  {d.hasAuth ? "auth set" : "no auth"}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleTestOtlp(d.id)}
                >
                  Test
                </button>
              </div>
            ))}
          </form>
        </div>
      )}

      {tab === "audit" && (
        <div className="panel">
          <div className="panel-body">
            {auditLogs.map((a) => (
              <div key={a.id} className="list-row">
                <span>
                  <strong>{a.actorDisplay}</strong> · <code>{a.action}</code> · {a.summary}
                </span>
                <span className="starter-meta">{formatLocalDateTime(a.createdAt)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "debug" && (
        <div className="panel">
          <form className="panel-body" onSubmit={(e) => void handleLookupDebug(e)}>
            <div className="compose-row">
              <FormField label="Request ID">
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    placeholder="Paste Request ID..."
                    value={debugId}
                    onChange={(e) => setDebugId(e.target.value)}
                  />
                )}
              </FormField>
              <button type="submit" className="btn btn-sm btn-primary">
                Lookup
              </button>
            </div>
            {debugJson !== null && <pre className="file-preview">{debugJson}</pre>}
          </form>
        </div>
      )}

      {tab === "admins" && (
        <div className="panel">
          <form className="panel-body" onSubmit={(e) => void handleAddAdmin(e)}>
            <div className="compose-row">
              <FormField label="OAuth provider">
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    value={newAdminProv}
                    onChange={(e) => setNewAdminProv(e.target.value)}
                    placeholder="provider"
                  />
                )}
              </FormField>
              <FormField label="Provider user ID">
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    value={newAdminId}
                    onChange={(e) => setNewAdminId(e.target.value)}
                    placeholder="provider_user_id"
                  />
                )}
              </FormField>
              <button type="submit" className="btn btn-sm btn-primary">
                Add Admin
              </button>
            </div>
            {admins.map((a) => (
              <div key={`${a.provider}-${a.provider_user_id}`} className="list-row">
                <span>
                  <code>{a.provider}</code> · {a.provider_user_id}
                </span>
                <span className="starter-meta">{a.note ?? ""}</span>
              </div>
            ))}
          </form>
        </div>
      )}
    </section>
  );
}
