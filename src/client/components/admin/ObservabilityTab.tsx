import type { FormEvent, ReactElement } from "react";
import type { OtlpRow } from "./types.js";

export interface ObservabilityTabProps {
  readonly destinations: readonly OtlpRow[];
  readonly otlpName: string;
  readonly otlpUrl: string;
  readonly otlpAuth: string;
  readonly onChangeName: (value: string) => void;
  readonly onChangeUrl: (value: string) => void;
  readonly onChangeAuth: (value: string) => void;
  readonly onAddDestination: (e: FormEvent) => void;
  readonly onTestDestination: (id: string) => void;
}

/**
 * Admin OTLP observability destination configuration and test span tab.
 */
export function ObservabilityTab({
  destinations,
  otlpName,
  otlpUrl,
  otlpAuth,
  onChangeName,
  onChangeUrl,
  onChangeAuth,
  onAddDestination,
  onTestDestination,
}: ObservabilityTabProps): ReactElement {
  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onAddDestination}>
        <input
          type="text"
          className="text-input"
          placeholder="Destination name"
          value={otlpName}
          onChange={(e) => onChangeName(e.target.value)}
        />
        <input
          type="url"
          className="text-input"
          placeholder="https://otlp.example.com/v1/traces"
          value={otlpUrl}
          onChange={(e) => onChangeUrl(e.target.value)}
        />
        <input
          type="password"
          className="text-input"
          placeholder="Authorization header value (write-only)"
          value={otlpAuth}
          onChange={(e) => onChangeAuth(e.target.value)}
        />
        <button type="submit" className="btn btn-sm btn-primary">
          Add OTLP Destination
        </button>
        {destinations.map((d) => (
          <div key={d.id} className="list-row">
            <span>
              <strong>{d.name}</strong> · <code>{d.endpointUrl}</code> ·{" "}
              {d.hasAuth ? "auth set" : "no auth"}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onTestDestination(d.id)}
            >
              Test
            </button>
          </div>
        ))}
      </form>
    </div>
  );
}
