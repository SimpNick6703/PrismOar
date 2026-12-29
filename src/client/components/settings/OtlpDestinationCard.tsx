import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import {
  DEFAULT_PLATFORM_OTLP_FIELDS,
  DEFAULT_USER_OTLP_FIELDS,
  isLangfuseOtlpUrl,
  parseOtlpExportFields,
  type OtlpExportFields,
  type UserOtlpPreferences,
} from "../../../shared/otlp-config.js";
import {
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { apiFetch } from "../../api.js";
import { FormField } from "../FormField.js";
import { PanelHeader } from "../PanelHeader.js";

export interface UserOtlpDestination {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly endpointUrl: string;
  readonly authHeaderName: string;
  readonly hasAuth: boolean;
  readonly authSchemeNormalized?: boolean | undefined;
  readonly updatedAt: number;
  readonly createdAt: number;
}

export interface UserOtlpTestResult {
  readonly destinationId: string;
  readonly ok: boolean;
  readonly statusCode?: number | undefined;
  readonly error?: string | undefined;
}

interface LoadedOtlpConfig {
  readonly destination: UserOtlpDestination | null;
  readonly preferences: UserOtlpPreferences;
}

const FIELD_OPTIONS: ReadonlyArray<{
  readonly key: keyof OtlpExportFields;
  readonly label: string;
}> = [
  { key: "model", label: "Model, reasoning effort & latency" },
  { key: "tokens", label: "Token usage & estimated INR cost" },
  { key: "routing", label: "Prism routing decision & confidence" },
  { key: "content", label: "Prompt & reply content (secret-redacted)" },
];

export function parseUserOtlpDestination(value: unknown): UserOtlpDestination | null {
  if (value === null) {
    return null;
  }
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const name = parseString(rec["name"]);
  const enabled = parseBoolean(rec["enabled"]);
  const endpointUrl = parseString(rec["endpointUrl"]);
  const authHeaderName = parseString(rec["authHeaderName"]);
  const hasAuth = parseBoolean(rec["hasAuth"]);
  const authSchemeNormalized = parseBoolean(rec["authSchemeNormalized"]) ?? undefined;
  const updatedAt = parseFiniteNumber(rec["updatedAt"]);
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (
    id === null ||
    name === null ||
    enabled === null ||
    endpointUrl === null ||
    authHeaderName === null ||
    hasAuth === null ||
    updatedAt === null ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id,
    name,
    enabled,
    endpointUrl,
    authHeaderName,
    hasAuth,
    ...(authSchemeNormalized !== undefined ? { authSchemeNormalized } : {}),
    updatedAt,
    createdAt,
  };
}

function parseUserOtlpPreferences(value: unknown): UserOtlpPreferences | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const platformOptOut = parseBoolean(rec["platformOptOut"]);
  if (platformOptOut === null) {
    return null;
  }
  return {
    platformOptOut,
    platformFields: parseOtlpExportFields(rec["platformFields"], DEFAULT_PLATFORM_OTLP_FIELDS),
    userFields: parseOtlpExportFields(rec["userFields"], DEFAULT_USER_OTLP_FIELDS),
  };
}

function parseLoadedOtlpConfig(value: unknown): LoadedOtlpConfig | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const rawDest = rec["destination"];
  const destination = rawDest === null ? null : parseUserOtlpDestination(rawDest);
  if (rawDest !== null && destination === null) {
    return null;
  }
  const preferences =
    rec["preferences"] === undefined
      ? {
          platformOptOut: false,
          platformFields: DEFAULT_PLATFORM_OTLP_FIELDS,
          userFields: DEFAULT_USER_OTLP_FIELDS,
        }
      : parseUserOtlpPreferences(rec["preferences"]);
  if (preferences === null) {
    return null;
  }
  return { destination, preferences };
}

function parseTestResult(value: unknown): UserOtlpTestResult | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const destinationId = parseString(rec["destinationId"]);
  const ok = parseBoolean(rec["ok"]);
  if (destinationId === null || ok === null) return null;
  const statusCode = parseFiniteNumber(rec["statusCode"]) ?? undefined;
  const error = parseString(rec["error"]) ?? undefined;
  return { destinationId, ok, statusCode, error };
}

function parseDeletedResult(value: unknown): { readonly deleted: boolean } | null {
  const rec = parseRecord(value);
  const deleted = parseBoolean(rec?.["deleted"]);
  return deleted === null ? null : { deleted };
}

function isSafeHttpsEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.port.length > 0 && parsed.port !== "443") {
      return false;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return false;
    }
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export interface OtlpDestinationCardProps {
  readonly onStatus: (msg: string) => void;
}

/**
 * Signed-in Settings card for configuring per-user OTLP export privacy controls
 * (platform opt-out + per-scope field selection) and one optional custom
 * OTLP/HTTP JSON endpoint (write-only encrypted authorization header).
 */
export function OtlpDestinationCard({ onStatus }: OtlpDestinationCardProps): ReactElement {
  const [saved, setSaved] = useState<UserOtlpDestination | null>(null);
  const [name, setName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [authHeaderName, setAuthHeaderName] = useState("Authorization");
  const [authorization, setAuthorization] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [platformOptOut, setPlatformOptOut] = useState(false);
  const [platformFields, setPlatformFields] = useState<OtlpExportFields>(
    DEFAULT_PLATFORM_OTLP_FIELDS,
  );
  const [userFields, setUserFields] = useState<OtlpExportFields>(DEFAULT_USER_OTLP_FIELDS);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localSuccess, setLocalSuccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        const res = await apiFetch("/api/me/observability/destination", parseLoadedOtlpConfig);
        if (cancelled || !res.ok || !res.envelope?.data) {
          return;
        }
        const { destination, preferences } = res.envelope.data;
        setSaved(destination);
        if (destination !== null) {
          setName(destination.name);
          setEndpointUrl(destination.endpointUrl);
          setAuthHeaderName(destination.authHeaderName);
          setEnabled(destination.enabled);
        }
        setPlatformOptOut(preferences.platformOptOut);
        setPlatformFields(preferences.platformFields);
        setUserFields(preferences.userFields);
      } catch {
        // Leave defaults if offline.
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  async function persistPreferences(
    nextOptOut: boolean,
    nextPlatformFields: OtlpExportFields,
    nextUserFields: OtlpExportFields,
    announce: boolean,
  ): Promise<boolean> {
    const res = await apiFetch("/api/me/observability/preferences", parseUserOtlpPreferences, {
      method: "PUT",
      body: JSON.stringify({
        platformOptOut: nextOptOut,
        platformFields: nextPlatformFields,
        userFields: nextUserFields,
      }),
    });
    if (res.ok && res.envelope?.data) {
      setPlatformOptOut(res.envelope.data.platformOptOut);
      setPlatformFields(res.envelope.data.platformFields);
      setUserFields(res.envelope.data.userFields);
      if (announce) {
        const msg = "OTLP export preferences saved.";
        setLocalSuccess(msg);
        onStatus(msg);
      }
      return true;
    }
    setLocalError(res.envelope?.message ?? "Could not save OTLP export preferences.");
    return false;
  }

  async function handleSavePreferences(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setLocalError(null);
    setLocalSuccess(null);
    try {
      await persistPreferences(platformOptOut, platformFields, userFields, true);
    } catch {
      setLocalError("Network error while saving OTLP export preferences.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    setLocalError(null);
    setLocalSuccess(null);

    const trimmedName = name.trim();
    const trimmedUrl = endpointUrl.trim();
    if (trimmedName.length === 0 || trimmedName.length > 80) {
      setLocalError("Destination name (1-80 characters) is required.");
      return;
    }
    if (trimmedUrl.length === 0 || trimmedUrl.length > 512 || !isSafeHttpsEndpoint(trimmedUrl)) {
      setLocalError("Endpoint must be a safe HTTPS URL on port 443.");
      return;
    }

    setBusy(true);
    try {
      const res = await apiFetch("/api/me/observability/destination", parseUserOtlpDestination, {
        method: "PUT",
        body: JSON.stringify({
          name: trimmedName,
          endpointUrl: trimmedUrl,
          authHeaderName: authHeaderName.trim() || "Authorization",
          ...(authorization.trim().length > 0 ? { authorization: authorization.trim() } : {}),
          enabled,
        }),
      });
      if (res.ok && res.envelope?.data) {
        setSaved(res.envelope.data);
        setAuthorization("");
        const prefsSaved = await persistPreferences(
          platformOptOut,
          platformFields,
          userFields,
          false,
        );
        if (!prefsSaved) {
          return;
        }
        const msg = res.envelope.data.authSchemeNormalized
          ? 'Custom OTLP destination saved. Added "Basic " prefix for Langfuse.'
          : "Custom OTLP destination saved.";
        setLocalSuccess(msg);
        onStatus(msg);
      } else {
        setLocalError(res.envelope?.message ?? "Could not save OTLP destination.");
      }
    } catch {
      setLocalError("Network error while saving OTLP destination.");
    } finally {
      setBusy(false);
    }
  }

  async function handleTest(): Promise<void> {
    if (busy || saved === null) return;
    setBusy(true);
    setLocalError(null);
    setLocalSuccess(null);
    try {
      const res = await apiFetch("/api/me/observability/destination/test", parseTestResult, {
        method: "POST",
      });
      if (res.ok && res.envelope?.data) {
        if (res.envelope.data.ok) {
          const msg = `OTLP test span delivered (HTTP ${res.envelope.data.statusCode ?? 200}).`;
          setLocalSuccess(msg);
          onStatus(msg);
        } else {
          setLocalError(res.envelope.data.error ?? "OTLP test span failed.");
        }
      } else {
        setLocalError(res.envelope?.message ?? "Could not send OTLP test span.");
      }
    } catch {
      setLocalError("Network error while testing OTLP destination.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (busy || saved === null) return;
    setBusy(true);
    setLocalError(null);
    setLocalSuccess(null);
    try {
      const res = await apiFetch("/api/me/observability/destination", parseDeletedResult, {
        method: "DELETE",
      });
      if (res.ok && res.envelope?.data?.deleted) {
        setSaved(null);
        setName("");
        setEndpointUrl("");
        setAuthHeaderName("Authorization");
        setAuthorization("");
        setEnabled(true);
        const msg = "Custom OTLP destination deleted.";
        setLocalSuccess(msg);
        onStatus(msg);
      } else {
        setLocalError(res.envelope?.message ?? "Could not delete OTLP destination.");
      }
    } catch {
      setLocalError("Network error while deleting OTLP destination.");
    } finally {
      setBusy(false);
    }
  }

  const langfuseTarget = isLangfuseOtlpUrl(endpointUrl);

  return (
    <div className="panel settings-card-wide">
      <PanelHeader title="Custom OTLP Observability">
        <span className="tile-tag">{saved !== null ? "1 / 1 saved" : "0 / 1 saved"}</span>
      </PanelHeader>
      <form className="panel-body" onSubmit={(e) => void handleSave(e)}>
        <div className="starter-meta">
          Send OpenTelemetry GenAI turn traces (model, tokens, routing, and optional secret-redacted
          prompt/reply content; never PrismOar system prompts) to your own HTTPS OTLP/HTTP JSON
          endpoint (for example, Langfuse, Grafana Cloud, or Axiom). Limit: 1 destination per
          account.
        </div>
        {localError !== null && (
          <div className="ws-tts-error" role="alert">
            {localError}
          </div>
        )}
        {localSuccess !== null && (
          <div className="tile-tag" role="status" aria-live="polite">
            {localSuccess}
          </div>
        )}

        <FormField id="user-otlp-name" label="Destination name">
          {({ id }) => (
            <input
              id={id}
              type="text"
              className="text-input"
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Langfuse"
              autoComplete="off"
            />
          )}
        </FormField>
        <FormField id="user-otlp-url" label="OTLP endpoint URL (HTTPS)">
          {({ id }) => (
            <input
              id={id}
              type="url"
              className="text-input"
              value={endpointUrl}
              disabled={busy}
              onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder="https://cloud.langfuse.com/api/public/otel/v1/traces"
              autoComplete="off"
            />
          )}
        </FormField>
        <FormField id="user-otlp-auth-header" label="Authorization header name">
          {({ id }) => (
            <input
              id={id}
              type="text"
              className="text-input"
              value={authHeaderName}
              disabled={busy}
              onChange={(e) => setAuthHeaderName(e.target.value)}
              placeholder="Authorization"
              autoComplete="off"
            />
          )}
        </FormField>
        <FormField
          id="user-otlp-auth-value"
          label={
            saved?.hasAuth
              ? "Authorization header value (saved, write-only; leave blank to keep)"
              : "Authorization header value (optional, write-only)"
          }
        >
          {({ id }) => (
            <input
              id={id}
              type="password"
              className="text-input"
              value={authorization}
              disabled={busy}
              onChange={(e) => setAuthorization(e.target.value)}
              placeholder={
                saved?.hasAuth
                  ? "Saved (enter new value to rotate)"
                  : langfuseTarget
                    ? "Basic <base64-key>"
                    : "Basic <base64-key> or Bearer <token>"
              }
              autoComplete="off"
            />
          )}
        </FormField>
        <div className="starter-meta">
          Include the scheme prefix (<code>Basic &lt;base64-key&gt;</code> for Langfuse or{" "}
          <code>Bearer &lt;token&gt;</code> for token collectors). For <code>*.langfuse.com</code>{" "}
          endpoints, a bare key without a scheme is automatically prefixed with{" "}
          <code>Basic </code>.
        </div>

        <label className="check-row">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span>Enable trace export for my turns</span>
        </label>

        <div className="starter-meta">Fields sent to your custom OTLP endpoint</div>
        {FIELD_OPTIONS.map((opt) => (
          <label key={`user-${opt.key}`} className="check-row">
            <input
              type="checkbox"
              checked={userFields[opt.key]}
              disabled={busy}
              onChange={(e) =>
                setUserFields((prev) => ({ ...prev, [opt.key]: e.target.checked }))
              }
            />
            <span>{opt.label}</span>
          </label>
        ))}

        <div className="starter-meta">
          Platform (system) OTLP privacy controls (defaults to full secret-redacted traces until
          you opt out)
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={platformOptOut}
            disabled={busy}
            onChange={(e) => setPlatformOptOut(e.target.checked)}
          />
          <span>Opt out of platform (system) OTLP tracing</span>
        </label>
        {FIELD_OPTIONS.map((opt) => (
          <label key={`platform-${opt.key}`} className="check-row">
            <input
              type="checkbox"
              checked={platformFields[opt.key]}
              disabled={busy || platformOptOut}
              onChange={(e) =>
                setPlatformFields((prev) => ({ ...prev, [opt.key]: e.target.checked }))
              }
            />
            <span>{opt.label} (platform)</span>
          </label>
        ))}

        <div className="ws-msg-actions">
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
            Save OTLP Destination
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => void handleSavePreferences()}
          >
            Save Privacy Preferences
          </button>
          {saved !== null && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void handleTest()}
              >
                Test Span
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                Delete
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
