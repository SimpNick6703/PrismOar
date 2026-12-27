import type { FormEvent, ReactElement } from "react";
import { FormField } from "../FormField.js";
import type { OtlpRow } from "./types.js";

interface ObservabilityTabProps {
  readonly destinations: readonly OtlpRow[];
  readonly name: string;
  readonly url: string;
  readonly auth: string;
  readonly onNameChange: (value: string) => void;
  readonly onUrlChange: (value: string) => void;
  readonly onAuthChange: (value: string) => void;
  readonly onAdd: (e: FormEvent) => void;
  readonly onTest: (id: string) => void;
}

export function ObservabilityTab({
  destinations,
  name,
  url,
  auth,
  onNameChange,
  onUrlChange,
  onAuthChange,
  onAdd,
  onTest,
}: ObservabilityTabProps): ReactElement {
  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onAdd}>
        <FormField label="Destination name">
          {({ id }) => (
            <input
              id={id}
              type="text"
              className="text-input"
              placeholder="Destination name"
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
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
              value={url}
              onChange={(e) => onUrlChange(e.target.value)}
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
              value={auth}
              onChange={(e) => onAuthChange(e.target.value)}
            />
          )}
        </FormField>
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
              aria-label={`Test ${d.name}`}
              onClick={() => onTest(d.id)}
            >
              Test
            </button>
          </div>
        ))}
      </form>
    </div>
  );
}
