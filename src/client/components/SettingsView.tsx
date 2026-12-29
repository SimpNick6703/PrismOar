import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { formatLocalDateTime } from "../../shared/format-time.js";
import {
  getSessionAzureDocConfig,
  setSessionAzureDocConfig,
} from "../doc-intel-session.js";
import { useListRemovalFocus } from "../focus-management.js";
import {
  getTtsPreferences,
  setTtsPreferences,
  type TtsPreferences,
} from "../tts-prefs.js";
import { FormField } from "./FormField.js";
import { PanelHeader } from "./PanelHeader.js";
import type { CreditsData } from "./settings/parsers.js";
import { OtlpDestinationCard } from "./settings/OtlpDestinationCard.js";
import { SpeechPreferencesPanel } from "./settings/SpeechPreferencesPanel.js";
import { useSettingsData } from "./settings/useSettingsData.js";

export type { CreditsData } from "./settings/parsers.js";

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

interface SettingsViewProps {
  readonly userAuditLogEnabled: boolean;
}

/**
 * Signed-in user settings panel: hosted INR credit %, BYOK key controls,
 * moderation & document intelligence preferences, linked identities, and
 * scoped personal activity log.
 */
export function SettingsView({ userAuditLogEnabled }: SettingsViewProps): ReactElement {
  const {
    credits,
    prefs,
    identities,
    auditLogs,
    byokInput,
    setByokInput,
    sessionByokActive,
    saveToD1,
    setSaveToD1,
    statusMsg,
    setStatusMsg,
    isSavingPrefs,
    isSavingByok,
    isDeletingByok,
    unlinkingProvider,
    handleSavePrefs,
    handleSaveByok,
    handleDeleteSavedByok,
    handleUnlink,
  } = useSettingsData(userAuditLogEnabled);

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
  const hostedCreditsFallbackRef = useRef<HTMLDivElement | null>(null);
  const connectedAccountsFallbackRef = useRef<HTMLDivElement | null>(null);
  const unlinkButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const savedByokKeys = useMemo(
    () => (credits?.byokSaved ? ["saved-byok"] : []),
    [credits?.byokSaved],
  );

  const focusSavedByokItem = useCallback((_key: string): void => {
    // Single-item list: removing the saved BYOK key always falls back to hostedCreditsFallbackRef.
  }, []);

  const focusHostedCreditsFallback = useCallback((): void => {
    hostedCreditsFallbackRef.current?.focus();
  }, []);

  const {
    recordRemoval: recordByokRemoval,
    clearPendingRemoval: clearPendingByokRemoval,
  } = useListRemovalFocus({
    itemKeys: savedByokKeys,
    focusItemByKey: focusSavedByokItem,
    focusFallback: focusHostedCreditsFallback,
  });

  async function handleDeleteByokKey(): Promise<void> {
    recordByokRemoval("saved-byok", 0);
    const ok = await handleDeleteSavedByok();
    if (!ok) {
      clearPendingByokRemoval();
    }
  }

  const identityKeys = useMemo(
    () => identities.map((id) => `${id.provider}-${id.providerUserId}`),
    [identities],
  );

  const focusUnlinkButtonByKey = useCallback((identityKey: string): void => {
    unlinkButtonRefs.current.get(identityKey)?.focus();
  }, []);

  const focusConnectedAccountsFallback = useCallback((): void => {
    connectedAccountsFallbackRef.current?.focus();
  }, []);

  const { recordRemoval, clearPendingRemoval } = useListRemovalFocus({
    itemKeys: identityKeys,
    minFocusableCount: 2,
    focusItemByKey: focusUnlinkButtonByKey,
    focusFallback: focusConnectedAccountsFallback,
  });

  async function handleUnlinkIdentity(
    provider: string,
    identityKey: string,
    index: number,
  ): Promise<void> {
    recordRemoval(identityKey, index);
    const ok = await handleUnlink(provider);
    if (!ok) {
      clearPendingRemoval();
    }
  }

  function updateTtsPrefs(next: TtsPreferences): void {
    setTtsPrefsState(next);
    setTtsPreferences(next);
    setStatusMsg("Speech (Bulbul TTS) preferences saved.");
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
        <div ref={hostedCreditsFallbackRef} className="panel" tabIndex={-1}>
          <PanelHeader title="Hosted Credits">
            <span className="tile-tag">
              {buildCreditMeterProps(credits, sessionByokActive).valueText}
            </span>
          </PanelHeader>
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
                disabled={isDeletingByok || isSavingByok}
                onClick={() => void handleDeleteByokKey()}
              >
                Delete saved D1 BYOK key
              </button>
            )}
          </div>
        </div>

        <div className="panel">
          <PanelHeader title="BYOK API Key">
            <span className="tile-tag">session-only default</span>
          </PanelHeader>
          <form className="panel-body" onSubmit={(e) => void handleSaveByok(e)}>
            <FormField id="byok-api-key-input" label="Provider API key">
              {({ id }) => (
                <input
                  id={id}
                  type="password"
                  className="text-input"
                  value={byokInput}
                  disabled={isSavingByok || isDeletingByok}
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
                disabled={isSavingByok || isDeletingByok}
                onChange={(e) => setSaveToD1(e.target.checked)}
              />
              <span>Opt in to save encrypted in D1 (AES-256-GCM, 15d TTL)</span>
            </label>
            <button type="submit" className="btn btn-sm btn-primary" disabled={isSavingByok || isDeletingByok}>
              {saveToD1 ? "Save Encrypted Key" : "Use For This Tab"}
            </button>
          </form>
        </div>

        <div className="panel">
          <PanelHeader title="Preferences" />
          <div className="panel-body">
            <label className="check-row">
              <input
                type="checkbox"
                checked={prefs.moderationOptOut}
                disabled={isSavingPrefs}
                onChange={(e) => void handleSavePrefs({ moderationOptOut: e.target.checked })}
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
                    window.localStorage.setItem(
                      "prismoar.showProvisionedModels",
                      checked ? "true" : "false",
                    );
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
              disabled={isSavingPrefs}
              onChange={(e) =>
                void handleSavePrefs({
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

        <SpeechPreferencesPanel ttsPrefs={ttsPrefs} onUpdateTtsPrefs={updateTtsPrefs} />

        <OtlpDestinationCard onStatus={setStatusMsg} />

        <div
          ref={connectedAccountsFallbackRef}
          className="panel settings-card-wide"
          tabIndex={-1}
        >
          <PanelHeader title="Connected Accounts" />
          <div className="panel-body">
            {identities.map((id, index) => {
              const identityKey = `${id.provider}-${id.providerUserId}`;
              return (
                <div key={identityKey} className="list-row">
                  <span>
                    <strong>{id.provider}</strong> · {id.providerUserId}
                  </span>
                  <button
                    ref={(el) => {
                      if (el !== null) {
                        unlinkButtonRefs.current.set(identityKey, el);
                      } else {
                        unlinkButtonRefs.current.delete(identityKey);
                      }
                    }}
                    type="button"
                    className="btn btn-sm"
                    aria-label={`Unlink ${id.provider}`}
                    disabled={identities.length <= 1 || unlinkingProvider !== null}
                    onClick={() => void handleUnlinkIdentity(id.provider, identityKey, index)}
                  >
                    Unlink
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {userAuditLogEnabled && (
        <div className="panel settings-audit-panel">
          <PanelHeader title="Your Activity Log">
            <span className="starter-meta">system local time</span>
          </PanelHeader>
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
