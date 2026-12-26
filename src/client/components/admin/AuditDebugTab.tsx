import type { FormEvent, ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import type { AuditRow } from "./types.js";

export interface AuditDebugTabProps {
  readonly mode: "audit" | "debug";
  readonly auditLogs: readonly AuditRow[];
  readonly debugId: string;
  readonly debugJson: string | null;
  readonly onChangeDebugId: (value: string) => void;
  readonly onLookupDebug: (e: FormEvent) => void;
}

/**
 * Admin Audit Logs and Request ID Debug Lookup tab views.
 */
export function AuditDebugTab({
  mode,
  auditLogs,
  debugId,
  debugJson,
  onChangeDebugId,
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
          <input
            type="text"
            className="text-input"
            placeholder="Paste Request ID..."
            value={debugId}
            onChange={(e) => onChangeDebugId(e.target.value)}
          />
          <button type="submit" className="btn btn-sm btn-primary">
            Lookup
          </button>
        </div>
        {debugJson !== null && <pre className="file-preview">{debugJson}</pre>}
      </form>
    </div>
  );
}
