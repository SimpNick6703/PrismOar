import { useState, type FormEvent, type ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { FormField } from "../FormField.js";
import type { GitSnapshotState } from "./git-export.js";

export interface GitSnapshotPanelProps {
  readonly state: GitSnapshotState;
  readonly finalizing: boolean;
  readonly finalizeError: string | null;
  readonly onFinalizeHead: (headSha: string) => Promise<boolean>;
  readonly onDismiss: () => void;
}

export function GitSnapshotPanel({
  state,
  finalizing,
  finalizeError,
  onFinalizeHead,
  onDismiss,
}: GitSnapshotPanelProps): ReactElement {
  const [headSha, setHeadSha] = useState("");

  async function handleFinalizeSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = headSha.trim();
    if (trimmed.length === 0 || finalizing) {
      return;
    }
    const ok = await onFinalizeHead(trimmed);
    if (ok) {
      setHeadSha("");
    }
  }

  return (
    <section
      className={`ws-git-panel${state.kind === "error" ? " is-error" : ""}`}
      role={state.kind === "error" ? "alert" : "status"}
      aria-live={state.kind === "error" ? "assertive" : "polite"}
      aria-label="Git snapshot status"
    >
      <div className="ws-git-panel-head">
        <strong>
          {state.kind === "prepared"
            ? state.finalizedHeadSha !== null
              ? "Git Snapshot Finalized"
              : "Git Snapshot Prepared"
            : state.kind === "unchanged"
              ? "NO_CHANGES_TO_EXPORT"
              : state.responseCode === "EXPORT_RATE_LIMITED"
                ? "Git Snapshot Rate Limited (5-per-24h)"
                : "Git Snapshot Error"}
        </strong>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onDismiss}
          aria-label="Dismiss Git snapshot panel"
        >
          Dismiss
        </button>
      </div>

      {state.kind === "prepared" && (
        <div className="ws-git-panel-body">
          <div className="ws-git-meta-grid">
            <span>
              <span className="starter-meta">Repo:</span> <code>{state.repoName}</code>
            </span>
            <span>
              <span className="starter-meta">Branch:</span> <code>{state.branch}</code>
            </span>
            <span>
              <span className="starter-meta">SHA-256:</span>{" "}
              <code title={state.contentSha256}>{state.contentSha256.slice(0, 16)}</code>
            </span>
            <span>
              <span className="starter-meta">Expires:</span>{" "}
              {formatLocalDateTime(state.expiresAt)}
            </span>
          </div>

          {state.finalizedHeadSha !== null ? (
            <p className="starter-meta">
              Status: <code>active</code> · head <code>{state.finalizedHeadSha}</code>
            </p>
          ) : (
            <form className="compose-row" onSubmit={(e) => void handleFinalizeSubmit(e)}>
              <FormField label="Pushed commit SHA" visuallyHidden>
                {({ id }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    value={headSha}
                    onChange={(e) => setHeadSha(e.target.value)}
                    placeholder="Commit SHA after push (7-64 hex chars)"
                    maxLength={64}
                    autoComplete="off"
                  />
                )}
              </FormField>
              <button type="submit" className="btn btn-sm btn-primary" disabled={finalizing}>
                {finalizing ? "Finalizing..." : "Finalize"}
              </button>
            </form>
          )}
          {finalizeError !== null && (
            <p className="starter-error-detail" role="alert">
              {finalizeError}
            </p>
          )}
        </div>
      )}

      {state.kind === "unchanged" && (
        <p className="starter-meta">
          No changes since the last Git snapshot (SHA-256{" "}
          <code title={state.contentSha256}>{state.contentSha256.slice(0, 16)}</code>).
        </p>
      )}

      {state.kind === "error" && (
        <p className="starter-error-detail">
          {state.responseCode === "EXPORT_RATE_LIMITED"
            ? "You have reached the 5-per-24h Git export limit. Try again after an earlier snapshot expires."
            : state.message}
        </p>
      )}
    </section>
  );
}
