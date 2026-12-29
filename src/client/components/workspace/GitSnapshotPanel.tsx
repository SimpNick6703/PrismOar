import { useState, type FormEvent, type ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { FormField } from "../FormField.js";
import { PanelHeader } from "../PanelHeader.js";
import { StatusBanner } from "../StatusBanner.js";
import type { GitSnapshotState } from "./git-export.js";

export interface GitSnapshotPanelProps {
  readonly state: GitSnapshotState;
  readonly finalizing: boolean;
  readonly finalizeError: string | null;
  readonly onFinalizeHead: (headSha: string) => Promise<boolean>;
  readonly onDismiss: () => void;
}

function buildCloneCommand(remoteUrl: string, cloneToken: string | undefined): string {
  const safeRemote = remoteUrl.replace(/["'`\r\n]/g, "");
  if (cloneToken === undefined || cloneToken.length === 0) {
    return `git clone "${safeRemote}"`;
  }
  const safeToken = cloneToken.replace(/["'`\r\n]/g, "");
  return `git -c http.extraHeader="Authorization: Bearer ${safeToken}" clone "${safeRemote}"`;
}

export function GitSnapshotPanel({
  state,
  finalizing,
  finalizeError,
  onFinalizeHead,
  onDismiss,
}: GitSnapshotPanelProps): ReactElement {
  const [headSha, setHeadSha] = useState("");
  const [copyNote, setCopyNote] = useState<string | null>(null);

  async function copyText(text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopyNote(`${label} copied.`);
    } catch {
      setCopyNote(`Copy failed—select the ${label.toLowerCase()} manually.`);
    }
  }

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

  const panelStatusMessage =
    state.kind === "prepared"
      ? state.finalizedHeadSha !== null
        ? `Git snapshot ready to clone on branch ${state.branch}.`
        : `Git snapshot prepared for repository ${state.repoName} on branch ${state.branch}.`
      : state.kind === "unchanged"
        ? "No changes since the last Git snapshot."
        : state.responseCode === "EXPORT_RATE_LIMITED"
          ? "You have reached the 5-per-24h Git export limit. Try again after an earlier snapshot expires."
          : state.message;
  const panelStatusTone = state.kind === "error" ? "assertive" : "polite";

  return (
    <section
      className={`ws-git-panel${state.kind === "error" ? " is-error" : ""}`}
      aria-label="Git snapshot status"
    >
      <PanelHeader
        className="ws-git-panel-head"
        title={
          state.kind === "prepared"
            ? state.finalizedHeadSha !== null
              ? "Git Snapshot Ready to Clone"
              : "Git Snapshot Prepared"
            : state.kind === "unchanged"
              ? "NO_CHANGES_TO_EXPORT"
              : state.responseCode === "EXPORT_RATE_LIMITED"
                ? "Git Snapshot Rate Limited (5-per-24h)"
                : "Git Snapshot Error"
        }
      >
        <button
          type="button"
          className="btn btn-sm"
          onClick={onDismiss}
          aria-label="Dismiss Git snapshot panel"
        >
          Dismiss
        </button>
      </PanelHeader>

      <StatusBanner
        message={panelStatusMessage}
        tone={panelStatusTone}
        visuallyHidden={state.kind !== "error"}
      />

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

          {state.remoteUrl !== undefined ? (
            <div className="ws-git-clone-box">
              <div className="ws-git-clone-row">
                <code className="ws-git-url">{state.remoteUrl}</code>
                <div className="ws-rename-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void copyText(state.remoteUrl ?? "", "Remote URL")}
                  >
                    Copy URL
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() =>
                      void copyText(
                        buildCloneCommand(state.remoteUrl ?? "", state.cloneToken),
                        "Clone command",
                      )
                    }
                  >
                    Copy git clone
                  </button>
                </div>
              </div>
              <p className="starter-meta">
                {state.finalizedHeadSha !== null ? (
                  <>
                    Includes <code>README.md</code>, <code>learning-map.json</code>, and{" "}
                    <code>transcript.md</code> on <code>{state.branch}</code>. Expires in 24h;{" "}
                    uses <code>http.extraHeader</code> so the read-only token is not saved in{" "}
                    <code>.git/config</code>.
                  </>
                ) : (
                  <>
                    1. Clone this temporary 24h repository using the command above (uses{" "}
                    <code>http.extraHeader</code> so the token is not written to{" "}
                    <code>.git/config</code>). 2. Add your exported notes, commit, and push to{" "}
                    <code>{state.branch}</code>. 3. Paste the pushed commit SHA below and click{" "}
                    <strong>Finalize</strong>.
                  </>
                )}
              </p>
              {copyNote !== null && <StatusBanner message={copyNote} tone="polite" />}
            </div>
          ) : (
            <p className="starter-meta">
              Snapshot reserved in D1 without a remote URL (Artifacts binding unavailable in this environment).
            </p>
          )}

          {state.finalizedHeadSha !== null ? (
            <p className="starter-meta">
              Status: <code>active</code> · head <code>{state.finalizedHeadSha}</code>
            </p>
          ) : (
            <form className="compose-row" onSubmit={(e) => void handleFinalizeSubmit(e)}>
              <FormField
                label="Pushed commit SHA"
                visuallyHidden
                hint="7-64 hexadecimal characters after git push"
                error={finalizeError}
              >
                {({ id, describedById, invalid }) => (
                  <input
                    id={id}
                    type="text"
                    className="text-input"
                    value={headSha}
                    onChange={(e) => setHeadSha(e.target.value)}
                    placeholder="Commit SHA after push (7-64 hex chars)"
                    maxLength={64}
                    autoComplete="off"
                    aria-describedby={describedById}
                    aria-invalid={invalid || undefined}
                  />
                )}
              </FormField>
              <button type="submit" className="btn btn-sm btn-primary" disabled={finalizing}>
                {finalizing ? "Finalizing..." : "Finalize"}
              </button>
            </form>
          )}
        </div>
      )}

      {state.kind === "unchanged" && (
        <p className="starter-meta">
          No changes since the last Git snapshot (SHA-256{" "}
          <code title={state.contentSha256}>{state.contentSha256.slice(0, 16)}</code>).
        </p>
      )}
    </section>
  );
}
