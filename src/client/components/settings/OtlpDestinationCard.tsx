import { useEffect, useState, type FormEvent, type ReactElement } from "react";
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
  readonly updatedAt: number;
  readonly createdAt: number;
}

export interface UserOtlpTestResult {
  readonly destinationId: string;
  readonly ok: boolean;
  readonly statusCode?: number | undefined;
  readonly error?: string | undefined;
}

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
  return { id, name, enabled, endpointUrl, authHeaderName, hasAuth, updatedAt, createdAt };
}

function parseOptionalUserOtlpDestination(
  value: unknown,
): { readonly destination: UserOtlpDestination | null } | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const rawDest = rec["destination"];
  if (rawDest === null) {
    return { destination: null };
  }
  const dest = parseUserOtlpDestination(rawDest);
  if (dest === null) {
    return null;
  }
  return { destination: dest };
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

export interface OtlpDestinationCardProps {
  readonly onStatus: (msg: string) => void;
}

/**
 * Signed-in Settings card for configuring the user's single optional custom
 * OTLP/HTTP JSON endpoint (write-only encrypted authorization header).
 */
export function OtlpDestinationCard({ onStatus }: OtlpDestinationCardProps): ReactElement {
  const [saved, setSaved] = useState<UserOtlpDestination | null>(null);
  const [name, setName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [authHeaderName, setAuthHeaderName] = useState("Authorization");
  const [authorization, setAuthorization] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        const res = await apiFetch(
          "/api/me/observability/destination",
          parseOptionalUserOtlpDestination,
        );
        if (cancelled || !res.ok || !res.envelope?.data) {
          return;
        }
        const dest = res.envelope.data.destination;
        setSaved(dest);
        if (dest !== null) {
          setName(dest.name);
          setEndpointUrl(dest.endpointUrl);
          setAuthHeaderName(dest.authHeaderName);
          setEnabled(dest.enabled);
        }
      } catch {
        // Leave empty if offline.
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSave(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setLocalError(null);
    try {
      const res = await apiFetch(
        "/api/me/observability/destination",
        parseUserOtlpDestination,
        {
          method: "PUT",
          body: JSON.stringify({
            name: name.trim(),
            endpointUrl: endpointUrl.trim(),
            authHeaderName: authHeaderName.trim() || "Authorization",
            ...(authorization.trim().length > 0 ? { authorization: authorization.trim() } : {}),
            enabled,
          }),
        },
      );
      if (res.ok && res.envelope?.data) {
        setSaved(res.envelope.data);
        setAuthorization("");
        onStatus("Custom OTLP destination saved.");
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
    try {
      const res = await apiFetch("/api/me/observability/destination/test", parseTestResult, {
        method: "POST",
      });
      if (res.ok && res.envelope?.data) {
        if (res.envelope.data.ok) {
          onStatus(`OTLP test span delivered (HTTP ${res.envelope.data.statusCode ?? 200}).`);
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
        onStatus("Custom OTLP destination deleted.");
      } else {
        setLocalError(res.envelope?.message ?? "Could not delete OTLP destination.");
      }
    } catch {
      setLocalError("Network error while deleting OTLP destination.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel settings-card-wide">
      <PanelHeader title="Custom OTLP Observability">
        <span className="tile-tag">{saved !== null ? "1 / 1 saved" : "0 / 1 saved"}</span>
      </PanelHeader>
      <form className="panel-body" onSubmit={(e) => void handleSave(e)}>
        <div className="starter-meta">
          Send redacted turn trace metadata (no prompt or reply text) to your own HTTPS OTLP/HTTP
          JSON endpoint (for example, Langfuse, Grafana Cloud, or Axiom) alongside platform
          observability. Limit: 1 destination per account.
        </div>
        {localError !== null && (
          <div className="ws-tts-error" role="alert">
            {localError}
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
              placeholder={saved?.hasAuth ? "Saved (enter new value to rotate)" : "Basic ... or Bearer ..."}
              autoComplete="off"
            />
          )}
        </FormField>
        <label className="check-row">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span>Enable trace export for my turns</span>
        </label>
        <div className="ws-msg-actions">
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
            Save OTLP Destination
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
