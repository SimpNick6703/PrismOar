import { useState, type ReactElement } from "react";
import {
  DOC_INTEL_LIMITS,
  isSupportedDocIntelLanguage,
  type DocIntelProviderId,
} from "../../../shared/doc-intel.js";
import { DOC_INTEL_LANGUAGES } from "../../doc-intel-languages.js";
import { PanelHeader } from "../PanelHeader.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import { ScrollableRegion } from "../ScrollableRegion.js";
import { StatusBanner } from "../StatusBanner.js";
import type { DocIntelUiState } from "./useDocIntel.js";

export interface DocIntelAttachPayload {
  readonly markdown: string;
  readonly language: string;
  readonly pageCount: number;
  readonly originalPages?: number | undefined;
  readonly trimmedPages?: number | undefined;
  readonly truncatedChars: boolean;
}

export interface DocIntelPanelProps {
  readonly provider: DocIntelProviderId;
  readonly state: DocIntelUiState;
  readonly onSubmitFile: (file: File, language: string, provider: DocIntelProviderId) => Promise<void>;
  readonly onInsertIntoChat: (attachment: DocIntelAttachPayload) => void;
  readonly onReset: () => void;
  readonly onDismiss: () => void;
}

/**
 * Validates the extracted document language code against the supported allowlist
 * and normalizes Sarvam's non-standard Odia code (`od-IN`) to canonical BCP-47 (`or-IN`)
 * for the HTML `lang` attribute (WCAG 2.2 SC 3.1.2, Technique H58).
 */
function resolvePreviewLang(language: string): string | undefined {
  const trimmed = language.trim();
  if (!isSupportedDocIntelLanguage(trimmed)) {
    return undefined;
  }
  return trimmed === "od-IN" ? "or-IN" : trimmed;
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

  const statusBannerMessage =
    state.kind === "validating"
      ? "Validating binary header and uploading document..."
      : state.kind === "polling"
        ? `Extracting text (${state.language}, poll #${state.attempt})...`
        : state.kind === "error"
          ? state.message
          : state.kind === "completed"
            ? `Extracted ${state.pageCount} page(s) · ${state.language}${
                state.trimmedPages !== undefined && state.originalPages !== undefined
                  ? ` · trimmed to first ${state.trimmedPages} of ${state.originalPages} pages (Sarvam 20-page limit)`
                  : ""
              }${state.truncated ? " · capped at 64K chars" : ""}`
            : null;
  const statusBannerTone = state.kind === "error" ? "assertive" : "polite";
  const previewLang =
    state.kind === "completed" && state.markdown.trim().length > 0
      ? resolvePreviewLang(state.language)
      : undefined;

  return (
    <section
      className={`ws-git-panel ws-doc-panel${state.kind === "error" ? " is-error" : ""}`}
      aria-label="Document AI extractor"
    >
      <PanelHeader
        className="ws-git-panel-head"
        title={`Document AI (${provider === "azure" ? "Azure Foundry BYOK" : "Sarvam"})`}
      >
        <button
          type="button"
          className="btn btn-sm"
          onClick={onDismiss}
          aria-label="Close Document AI panel"
        >
          Close
        </button>
      </PanelHeader>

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
            aria-label={
              busy
                ? "Processing..., PDF or image extraction"
                : "Upload PDF / Image, PDF, PNG, or JPEG for text extraction"
            }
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
        {provider === "azure" ? "Azure (28 MB base64 RAM guard)" : "Sarvam (first 20 pages extracted automatically if PDF is longer)"} · 100 MB Worker body cap ·
        magic-byte verified <code>.pdf</code>, <code>.png</code>, <code>.jpg</code>/<code>.jpeg</code>.
      </p>

      {statusBannerMessage !== null && (
        <StatusBanner message={statusBannerMessage} tone={statusBannerTone} />
      )}

      {state.kind === "completed" && (
        <div className="ws-doc-result">
          <div className="ws-git-panel-head">
            <span className="starter-meta">
              Ready to attach ({state.pageCount} page(s) · {state.language} ·{" "}
              {state.markdown.length.toLocaleString()} chars)
            </span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={state.markdown.trim().length === 0}
              onClick={() =>
                onInsertIntoChat({
                  markdown: state.markdown,
                  language: state.language,
                  pageCount: state.pageCount,
                  originalPages: state.originalPages,
                  trimmedPages: state.trimmedPages,
                  truncatedChars: state.truncated,
                })
              }
            >
              Attach to Chat
            </button>
          </div>
          <ScrollableRegion
            className="ws-doc-preview"
            label="Extracted document preview"
            lang={previewLang}
          >
            {state.markdown.trim().length > 0 ? (
              <SafeMarkdown text={state.markdown} />
            ) : (
              <span className="starter-meta">No readable text was detected in this document.</span>
            )}
          </ScrollableRegion>
        </div>
      )}
    </section>
  );
}
