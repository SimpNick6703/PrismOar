import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { formatLocalDateTime } from "../../shared/format-time.js";
import { TTS_LANGUAGES } from "../../shared/doc-intel.js";
import {
  isNullableNumber,
  isNullableString,
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../../shared/runtime-guards.js";
import { apiFetch, getSessionByokKey, setSessionByokKey } from "../api.js";
import {
  getSessionAzureDocConfig,
  setSessionAzureDocConfig,
} from "../doc-intel-session.js";
import {
  getTtsPreferences,
  setTtsPreferences,
  voicePresetsForModel,
  type TtsModelId,
  type TtsPreferences,
  type TtsReadingMode,
} from "../tts-prefs.js";
import { FormField } from "./FormField.js";

export interface CreditsData {
  readonly percentUsed: number;
  readonly dailyLimitInr: number;
  readonly expiresAt: string;
  readonly byokSaved: boolean;
  readonly byokExpiresAt: number | null;
}

export interface CreditMeterAriaProps {
  readonly valueNow: number;
  readonly valueText: string;
}

/**
 * Computes clamped 0..100 numeric value and spoken value text for the hosted
 * credit meter.
 */
export function buildCreditMeterProps(
  credits: CreditsData | null,
  sessionByokActive = false,
): CreditMeterAriaProps {
  const raw = credits?.percentUsed ?? 0;
  const safe = Number.isFinite(raw) ? raw : 0;
  const valueNow = Math.max(0, Math.min(100, Math.round(safe)));
  const valueText =
    credits?.byokSaved || sessionByokActive ? "BYOK active" : `${valueNow}% used`;
  return { valueNow, valueText };
}

/**
 * Accessible hosted credit usage meter exposing WCAG 4.1.2 meter semantics.
 */
export function CreditMeter({
  credits,
  sessionByokActive = false,
}: {
  readonly credits: CreditsData | null;
  readonly sessionByokActive?: boolean;
}): ReactElement {
  const { valueNow, valueText } = buildCreditMeterProps(credits, sessionByokActive);
  return (
    <meter
      className="credit-meter"
      role="meter"
      min={0}
      max={100}
      value={valueNow}
      aria-label="Hosted credits used"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={valueNow}
      aria-valuetext={valueText}
    >
      {valueText}
    </meter>
  );
}

interface PreferencesData {
  readonly moderationOptOut: boolean;
  readonly docIntelProvider: "sarvam" | "azure";
}

interface IdentityItem {
  readonly provider: string;
  readonly providerUserId: string;
  readonly createdAt: number;
}

interface AuditEntry {
  readonly id: string;
  readonly action: string;
  readonly summary: string;
  readonly requestId: string | null;
  readonly createdAt: number;
}

interface SettingsViewProps {
  readonly userAuditLogEnabled: boolean;
}

const parseDocIntelProvider = parseLiteral<"sarvam" | "azure">("sarvam", "azure");

function parseCreditsData(value: unknown): CreditsData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const percentUsed = parseFiniteNumber(rec["percentUsed"]);
  const dailyLimitInr = parseFiniteNumber(rec["dailyLimitInr"]);
  const expiresAt = parseString(rec["expiresAt"]);
  const byokSaved = parseBoolean(rec["byokSaved"]);
  const byokExpiresAt = rec["byokExpiresAt"];
  if (
    percentUsed === null ||
    dailyLimitInr === null ||
    expiresAt === null ||
    byokSaved === null ||
    !isNullableNumber(byokExpiresAt)
  ) {
    return null;
  }
  return { percentUsed, dailyLimitInr, expiresAt, byokSaved, byokExpiresAt };
}

function parsePreferencesData(value: unknown): PreferencesData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const moderationOptOut = parseBoolean(rec["moderationOptOut"]);
  const docIntelProvider = parseDocIntelProvider(rec["docIntelProvider"]);
  if (moderationOptOut === null || docIntelProvider === null) {
    return null;
  }
  return { moderationOptOut, docIntelProvider };
}

function parseIdentityItem(value: unknown): IdentityItem | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseString(rec["provider"]);
  const providerUserId = parseString(rec["providerUserId"]);
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (provider === null || providerUserId === null || createdAt === null) {
    return null;
  }
  return { provider, providerUserId, createdAt };
}

const parseIdentityItems = parseArray(parseIdentityItem);

function parseAuditEntry(value: unknown): AuditEntry | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const action = parseString(rec["action"]);
  const summary = parseString(rec["summary"]);
  const requestId = rec["requestId"];
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (
    id === null ||
    action === null ||
    summary === null ||
    !isNullableString(requestId) ||
    createdAt === null
  ) {
    return null;
  }
  return { id, action, summary, requestId, createdAt };
}

const parseAuditEntries = parseArray(parseAuditEntry);

function parseSavedByok(value: unknown): { readonly saved: boolean; readonly last4: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const saved = parseBoolean(rec["saved"]);
  const last4 = parseString(rec["last4"]);
  if (saved === null || last4 === null) return null;
  return { saved, last4 };
}

function parseDeletedFlag(value: unknown): { readonly deleted: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const deleted = parseBoolean(rec["deleted"]);
  if (deleted === null) return null;
  return { deleted };
}

function parseUnlinkedFlag(value: unknown): { readonly unlinked: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const unlinked = parseBoolean(rec["unlinked"]);
  if (unlinked === null) return null;
  return { unlinked };
}

/**
 * Signed-in user settings panel: hosted INR credit %, BYOK key controls,
 * moderation & document intelligence preferences, linked identities, and
 * scoped personal activity log.
 */
export function SettingsView({ userAuditLogEnabled }: SettingsViewProps): ReactElement {
  const [credits, setCredits] = useState<CreditsData | null>(null);
  const [prefs, setPrefs] = useState<PreferencesData>({
    moderationOptOut: false,
    docIntelProvider: "sarvam",
  });
  const [identities, setIdentities] = useState<readonly IdentityItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<readonly AuditEntry[]>([]);
  const [byokInput, setByokInput] = useState<string>(() => getSessionByokKey());
  const [sessionByokActive, setSessionByokActive] = useState<boolean>(
    () => getSessionByokKey().length > 0,
  );
  const [saveToD1, setSaveToD1] = useState(false);
  const [azureEndpoint, setAzureEndpoint] = useState<string>(
    () => getSessionAzureDocConfig().endpoint,
  );
  const [azureKey, setAzureKey] = useState<string>(
    () => getSessionAzureDocConfig().apiKey,
  );
  const [ttsPrefs, setTtsPrefsState] = useState<TtsPreferences>(() => getTtsPreferences());
  const [showProvisioned, setShowProvisioned] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("prismoar.showProvisionedModels") === "true";
    } catch {
      return false;
    }
  });
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  async function refreshAll(): Promise<void> {
    const [credRes, prefRes, idRes] = await Promise.all([
      apiFetch("/api/me/credits", parseCreditsData),
      apiFetch("/api/me/preferences", parsePreferencesData),
      apiFetch("/api/me/identities", parseIdentityItems),
    ]);
    if (credRes.ok && credRes.envelope?.data) setCredits(credRes.envelope.data);
    if (prefRes.ok && prefRes.envelope?.data) setPrefs(prefRes.envelope.data);
    if (idRes.ok && idRes.envelope?.data) setIdentities(idRes.envelope.data);
    if (userAuditLogEnabled) {
      const logRes = await apiFetch("/api/me/audit-logs", parseAuditEntries);
      if (logRes.ok && logRes.envelope?.data) setAuditLogs(logRes.envelope.data);
    }
  }

  useEffect(() => {
    void refreshAll();
  }, [userAuditLogEnabled]);

  function updateTtsPrefs(next: TtsPreferences): void {
    setTtsPrefsState(next);
    setTtsPreferences(next);
    setStatusMsg("Speech (Bulbul TTS) preferences saved.");
  }

  async function handleSavePrefs(next: PreferencesData): Promise<void> {
    const res = await apiFetch("/api/me/preferences", parsePreferencesData, {
      method: "PATCH",
      body: JSON.stringify(next),
    });
    if (res.ok && res.envelope?.data) {
      setPrefs(res.envelope.data);
      setStatusMsg(`Preferences saved (${res.envelope.requestId.slice(0, 8)}).`);
      if (userAuditLogEnabled) void refreshAll();
    } else {
      setStatusMsg(res.envelope?.message ?? "Could not save preferences.");
    }
  }

  async function handleSaveByok(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = byokInput.trim();
    if (!saveToD1) {
      setSessionByokKey(trimmed);
      setSessionByokActive(trimmed.length > 0);
      setStatusMsg(
        trimmed.length > 0
          ? "Key stored in this tab's session only (clears when tab closes)."
          : "Session key cleared.",
      );
      return;
    }
    if (trimmed.length < 8) {
      setStatusMsg("Enter a valid API key before saving to D1.");
      return;
    }
    const res = await apiFetch("/api/settings/sarvam", parseSavedByok, {
      method: "POST",
      body: JSON.stringify({ apiKey: trimmed, planTier: "payg", maxOutputTokens: 4096 }),
    });
    if (res.ok && res.envelope?.data) {
      setSessionByokKey("");
      setSessionByokActive(false);
      setByokInput("");
      setStatusMsg(`Encrypted key saved (ending ${res.envelope.data.last4}, 15d TTL).`);
      void refreshAll();
    } else {
      setStatusMsg(res.envelope?.message ?? "Failed to save encrypted key.");
    }
  }

  async function handleDeleteSavedByok(): Promise<void> {
    const res = await apiFetch("/api/settings/sarvam", parseDeletedFlag, { method: "DELETE" });
    if (res.ok) {
      setStatusMsg("Saved BYOK key removed from D1.");
      void refreshAll();
    }
  }

  async function handleUnlink(provider: string): Promise<void> {
    const res = await apiFetch(`/api/me/identities/${provider}`, parseUnlinkedFlag, {
      method: "DELETE",
    });
    if (res.ok) {
      setStatusMsg(`Unlinked ${provider}.`);
      void refreshAll();
    } else {
      setStatusMsg(res.envelope?.message ?? "Cannot unlink last identity.");
    }
  }

  return (
    <section>
      <div className="section-title">
        <h1>Settings &amp; Credentials</h1>
        <span className="starter-meta" role="status" aria-live="polite">
          {statusMsg ?? ""}
        </span>
      </div>

      <div className="settings-grid">
        <div className="panel">
          <div className="panel-head">
            <strong>Hosted Credits</strong>
            <span className="tile-tag">
              {buildCreditMeterProps(credits, sessionByokActive).valueText}
            </span>
          </div>
          <div className="panel-body">
            <div className="starter-meta">
              Daily hosted budget: {credits?.dailyLimitInr ?? 0} INR (BYOK exempt).
            </div>
            {credits?.expiresAt && (
              <div className="starter-meta">
                Expires: {formatLocalDateTime(credits.expiresAt)}
              </div>
            )}
            <CreditMeter credits={credits} sessionByokActive={sessionByokActive} />
            {credits?.byokSaved && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleDeleteSavedByok()}
              >
                Delete saved D1 BYOK key
              </button>
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <strong>BYOK API Key</strong>
            <span className="tile-tag">session-only default</span>
          </div>
          <form className="panel-body" onSubmit={(e) => void handleSaveByok(e)}>
            <FormField id="byok-api-key-input" label="Provider API key">
              {({ id }) => (
                <input
                  id={id}
                  type="password"
                  className="text-input"
                  value={byokInput}
                  onChange={(e) => setByokInput(e.target.value)}
                  placeholder="Paste provider API key..."
                  autoComplete="off"
                />
              )}
            </FormField>
            <label className="check-row">
              <input
                type="checkbox"
                checked={saveToD1}
                onChange={(e) => setSaveToD1(e.target.checked)}
              />
              <span>Opt in to save encrypted in D1 (AES-256-GCM, 15d TTL)</span>
            </label>
            <button type="submit" className="btn btn-sm btn-primary">
              {saveToD1 ? "Save Encrypted Key" : "Use For This Tab"}
            </button>
          </form>
        </div>

        <div className="panel">
          <div className="panel-head">
            <strong>Preferences</strong>
          </div>
          <div className="panel-body">
            <label className="check-row">
              <input
                type="checkbox"
                checked={prefs.moderationOptOut}
                onChange={(e) =>
                  void handleSavePrefs({ ...prefs, moderationOptOut: e.target.checked })
                }
              />
              <span>Opt out of input moderation screening</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={showProvisioned}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setShowProvisioned(checked);
                  try {
                    window.localStorage.setItem("prismoar.showProvisionedModels", checked ? "true" : "false");
                  } catch {
                    // Ignore storage errors.
                  }
                  setStatusMsg(
                    checked
                      ? "Provisioned models enabled in Workspace model picker (requires BYOK access)."
                      : "Showing serverless models only in Workspace model picker.",
                  );
                }}
              />
              <span>Show provisioned / non-serverless models (BYOK)</span>
            </label>
            <label className="starter-meta" htmlFor="doc-intel-select">
              Document intelligence provider
            </label>
            <select
              id="doc-intel-select"
              className="text-input"
              value={prefs.docIntelProvider}
              onChange={(e) =>
                void handleSavePrefs({
                  ...prefs,
                  docIntelProvider: e.target.value === "azure" ? "azure" : "sarvam",
                })
              }
            >
              <option value="sarvam">Sarvam (default)</option>
              <option value="azure">Azure Document Intelligence (BYOK)</option>
            </select>
            {prefs.docIntelProvider === "azure" && (
              <form
                className="settings-azure-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  setSessionAzureDocConfig({ endpoint: azureEndpoint, apiKey: azureKey });
                  setStatusMsg(
                    azureEndpoint.trim().length > 0 && azureKey.trim().length > 0
                      ? "Azure Document Intelligence session credentials saved (this tab only)."
                      : "Azure Document Intelligence session credentials cleared.",
                  );
                }}
              >
                <FormField id="azure-doc-endpoint" label="Azure Foundry endpoint (HTTPS)">
                  {({ id }) => (
                    <input
                      id={id}
                      type="url"
                      className="text-input"
                      value={azureEndpoint}
                      onChange={(e) => setAzureEndpoint(e.target.value)}
                      placeholder="https://your-resource.cognitiveservices.azure.com"
                      autoComplete="off"
                    />
                  )}
                </FormField>
                <FormField id="azure-doc-key" label="Azure Document Intelligence API key">
                  {({ id }) => (
                    <input
                      id={id}
                      type="password"
                      className="text-input"
                      value={azureKey}
                      onChange={(e) => setAzureKey(e.target.value)}
                      placeholder="Paste Azure key (session-only)"
                      autoComplete="off"
                    />
                  )}
                </FormField>
                <button type="submit" className="btn btn-sm btn-primary">
                  Save Azure Session Config
                </button>
              </form>
            )}
            <span className="starter-meta">
              Doc AI limits: 1 file/job · 20 MB Sarvam / 10 MB Azure (28 MB base64 RAM guard) · 100 MB Worker body cap · 23 languages.
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <strong>Speech (Bulbul TTS)</strong>
            <span className="tile-tag">{ttsPrefs.model}</span>
          </div>
          <div className="panel-body">
            <label className="starter-meta" htmlFor="tts-model-select">
              TTS model
            </label>
            <select
              id="tts-model-select"
              className="text-input"
              value={ttsPrefs.model}
              onChange={(e) => {
                const model: TtsModelId =
                  e.target.value === "bulbul:v3" ? "bulbul:v3" : "bulbul:v4-flash";
                updateTtsPrefs({ ...ttsPrefs, model, voice: "" });
              }}
            >
              <option value="bulbul:v4-flash">Bulbul v4 Flash (latest)</option>
              <option value="bulbul:v3">Bulbul v3 (classic speakers)</option>
            </select>

            <label className="starter-meta" htmlFor="tts-voice-select">
              Voice / speaker preset
            </label>
            <select
              id="tts-voice-select"
              className="text-input"
              value={
                voicePresetsForModel(ttsPrefs.model).some((v) => v.id === ttsPrefs.voice)
                  ? ttsPrefs.voice
                  : ""
              }
              onChange={(e) => updateTtsPrefs({ ...ttsPrefs, voice: e.target.value })}
            >
              {voicePresetsForModel(ttsPrefs.model).map((preset) => (
                <option key={preset.id || "default"} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>

            {ttsPrefs.model === "bulbul:v4-flash" && (
              <FormField id="tts-custom-voice" label="Custom v4-flash persona ID (optional)">
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    value={ttsPrefs.voice}
                    onChange={(e) => updateTtsPrefs({ ...ttsPrefs, voice: e.target.value.trim() })}
                    placeholder="e.g. simran_en_customer"
                    maxLength={64}
                    autoComplete="off"
                  />
                )}
              </FormField>
            )}

            <label className="starter-meta" htmlFor="tts-language-select">
              Default speech language
            </label>
            <select
              id="tts-language-select"
              className="text-input"
              value={ttsPrefs.language}
              onChange={(e) => updateTtsPrefs({ ...ttsPrefs, language: e.target.value })}
            >
              <option value="">Auto (en-IN)</option>
              {TTS_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.nativeLabel} — {lang.label} ({lang.code})
                </option>
              ))}
            </select>

            <label className="starter-meta" htmlFor="tts-mode-select">
              Reading mode for long replies
            </label>
            <select
              id="tts-mode-select"
              className="text-input"
              value={ttsPrefs.mode}
              onChange={(e) => {
                const mode: TtsReadingMode =
                  e.target.value === "headings" || e.target.value === "full"
                    ? e.target.value
                    : "summary";
                updateTtsPrefs({ ...ttsPrefs, mode });
              }}
            >
              <option value="summary">Smart summary + headings (recommended)</option>
              <option value="headings">Headings &amp; sections only</option>
              <option value="full">Full cleaned text (up to 2,000 chars)</option>
            </select>

            <label className="starter-meta" htmlFor="tts-pace-range">
              Speech pace: {ttsPrefs.pace.toFixed(2)}x
            </label>
            <input
              id="tts-pace-range"
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={ttsPrefs.pace}
              onChange={(e) =>
                updateTtsPrefs({ ...ttsPrefs, pace: Number(e.target.value) || 1.0 })
              }
            />
          </div>
        </div>

        <div className="panel settings-card-wide">
          <div className="panel-head">
            <strong>Connected Accounts</strong>
          </div>
          <div className="panel-body">
            {identities.map((id) => (
              <div key={`${id.provider}-${id.providerUserId}`} className="list-row">
                <span>
                  <strong>{id.provider}</strong> · {id.providerUserId}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={identities.length <= 1}
                  onClick={() => void handleUnlink(id.provider)}
                >
                  Unlink
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>

      {userAuditLogEnabled && (
        <div className="panel settings-audit-panel">
          <div className="panel-head">
            <strong>Your Activity Log</strong>
            <span className="starter-meta">system local time</span>
          </div>
          <div className="panel-body">
            {auditLogs.length === 0 ? (
              <span className="starter-meta">No activity logged yet.</span>
            ) : (
              auditLogs.map((entry) => (
                <div key={entry.id} className="list-row">
                  <span>
                    <code>{entry.action}</code> · {entry.summary}
                  </span>
                  <span className="starter-meta">
                    {formatLocalDateTime(entry.createdAt)}
                    {entry.requestId !== null ? ` · ${entry.requestId.slice(0, 8)}` : ""}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </section>
  );
}
