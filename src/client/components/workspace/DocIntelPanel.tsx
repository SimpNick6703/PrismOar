import { useState, type ReactElement } from "react";
import {
  DOC_INTEL_LANGUAGES,
  DOC_INTEL_LIMITS,
  type DocIntelProviderId,
} from "../../../shared/doc-intel.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import type { DocIntelUiState } from "./useDocIntel.js";

export interface DocIntelPanelProps {
  readonly provider: DocIntelProviderId;
  readonly state: DocIntelUiState;
  readonly onSubmitFile: (file: File, language: string, provider: DocIntelProviderId) => Promise<void>;
  readonly onInsertIntoChat: (markdown: string, language: string) => void;
  readonly onReset: () => void;
  readonly onDismiss: () => void;
}

/**
 * Collapsible Document AI extraction panel supporting English + 22 scheduled
 * Indian languages, strict magic-byte pre-validation, safe Markdown preview,
 * and one-click insertion into the active learning chat composer.
 */
export function DocIntelPanel({
  provider,
  state,
  onSubmitFile,
  onInsertIntoChat,
  onReset,
  onDismiss,
}: DocIntelPanelProps): ReactElement {
  const [language, setLanguage] = useState("en-IN");
  const busy = state.kind === "validating" || state.kind === "polling";
  const maxMb =
    provider === "azure"
      ? Math.floor(DOC_INTEL_LIMITS.maxFileBytesAzure / (1024 * 1024))
      : Math.floor(DOC_INTEL_LIMITS.maxFileBytesSarvam / (1024 * 1024));

  return (
    <section
      className={`ws-git-panel ws-doc-panel${state.kind === "error" ? " is-error" : ""}`}
      aria-label="Document AI extractor"
    >
      <div className="ws-git-panel-head">
        <strong>
          Document AI ({provider === "azure" ? "Azure Foundry BYOK" : "Sarvam"})
        </strong>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onDismiss}
          aria-label="Close Document AI panel"
        >
          Close
        </button>
      </div>

      <div className="ws-doc-controls">
        <div className="ws-doc-lang-field">
          <label className="starter-meta" htmlFor="doc-intel-language">
            Document language (23 supported)
          </label>
          <select
            id="doc-intel-language"
            className="text-input ws-model-select"
            value={language}
            disabled={busy}
            onChange={(e) => setLanguage(e.target.value)}
          >
            {DOC_INTEL_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.nativeLabel} — {lang.label} ({lang.code})
              </option>
            ))}
          </select>
        </div>

        <label className={`btn btn-sm btn-primary ws-import-label${busy ? " is-disabled" : ""}`}>
          {busy ? "Processing..." : "Upload PDF / Image"}
          <input
            type="file"
            className="sr-only"
            accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
            disabled={busy}
            aria-label="Upload PDF, PNG, or JPEG document for text extraction"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file !== undefined) {
                void onSubmitFile(file, language, provider);
              }
            }}
          />
        </label>

        {(state.kind === "polling" || state.kind === "completed" || state.kind === "error") && (
          <button type="button" className="btn btn-sm" onClick={onReset}>
            {busy ? "Cancel" : "Clear"}
          </button>
        )}
      </div>

      <p className="starter-meta">
        Transient only (raw file discarded after extraction). 1 file per job · max {maxMb} MB for{" "}
        {provider === "azure" ? "Azure (28 MB base64 RAM guard)" : "Sarvam"} · 100 MB Worker body cap ·
        magic-byte verified `.pdf`, `.png`, `.jpg`/`.jpeg`.
      </p>

      {state.kind === "validating" && (
        <p className="starter-meta" role="status" aria-live="polite">
          Validating binary header and uploading document...
        </p>
      )}

      {state.kind === "polling" && (
        <p className="starter-meta" role="status" aria-live="polite">
          Extracting text ({state.language}, poll #{state.attempt})...
        </p>
      )}

      {state.kind === "error" && (
        <p className="starter-error-detail" role="alert">
          {state.message}
        </p>
      )}

      {state.kind === "completed" && (
        <div className="ws-doc-result" role="status" aria-live="polite">
          <div className="ws-git-panel-head">
            <span className="starter-meta">
              Extracted {state.pageCount} page(s) · {state.language}
              {state.truncated ? " · truncated to 64K chars" : ""}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={state.markdown.trim().length === 0}
              onClick={() => onInsertIntoChat(state.markdown, state.language)}
            >
              Insert into Chat
            </button>
          </div>
          <div className="ws-doc-preview">
            {state.markdown.trim().length > 0 ? (
              <SafeMarkdown text={state.markdown} />
            ) : (
              <span className="starter-meta">No readable text was detected in this document.</span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
