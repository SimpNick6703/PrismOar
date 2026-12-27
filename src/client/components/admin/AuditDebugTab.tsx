import type { FormEvent, ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { FormField } from "../FormField.js";
import { ScrollableRegion } from "../ScrollableRegion.js";
import type { AuditRow } from "./types.js";

interface AuditDebugTabProps {
  readonly mode: "audit" | "debug";
  readonly auditLogs: readonly AuditRow[];
  readonly debugId: string;
  readonly debugJson: string | null;
  readonly onDebugIdChange: (value: string) => void;
  readonly onLookupDebug: (e: FormEvent) => void;
}

export function AuditDebugTab({
  mode,
  auditLogs,
  debugId,
  debugJson,
  onDebugIdChange,
  onLookupDebug,
}: AuditDebugTabProps): ReactElement {
  if (mode === "audit") {
    return (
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
    );
  }

  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onLookupDebug}>
        <div className="compose-row">
          <FormField label="Request ID">
            {({ id }) => (
              <input
                id={id}
                type="text"
                className="text-input"
                placeholder="Paste Request ID..."
                value={debugId}
                onChange={(e) => onDebugIdChange(e.target.value)}
              />
            )}
          </FormField>
          <button type="submit" className="btn btn-sm btn-primary">
            Lookup
          </button>
        </div>
        {debugJson !== null && (
          <ScrollableRegion
            as="pre"
            className="file-preview"
            label="Request debug JSON output"
          >
            {debugJson}
          </ScrollableRegion>
        )}
      </form>
    </div>
  );
}
