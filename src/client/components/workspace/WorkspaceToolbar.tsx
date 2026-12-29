import { useEffect, useRef, type ReactElement, type RefObject } from "react";
import {
  getReasoningEffortOptions,
  normalizeReasoningEffortForModel,
  type ReasoningEffort,
} from "../../../shared/reasoning.js";
import { getSessionByokKey } from "../../api.js";
import type { WorkspaceModelItem } from "../../workspace-state.js";
import { LAST_MODEL_STORAGE_KEY, type CreditsSummary, type Orientation } from "./parsers.js";

export interface WorkspaceToolbarProps {
  readonly leftCollapsed: boolean;
  readonly onToggleLeft: () => void;
  readonly orientation: Orientation;
  readonly onSelectOrientation: (orientation: Orientation) => void;
  readonly chatCollapsed: boolean;
  readonly onToggleChat: () => void;
  readonly signedIn: boolean;
  readonly activeThreadId: string | null;
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
  readonly onSelectModel: (modelId: string) => void;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly onSelectReasoningEffort?: ((effort: ReasoningEffort) => void) | undefined;
  readonly credits: CreditsSummary | null;
  readonly importing: boolean;
  readonly preparingGitSnapshot: boolean;
  readonly docIntelOpen?: boolean;
  readonly onToggleDocIntel?: () => void;
  readonly onImportJsonFile: (file: File) => Promise<void>;
  readonly onPrepareGitSnapshot: () => Promise<void>;
  readonly onExportJson: () => void;
  readonly workspaceError: string | null;
  readonly onDismissError: () => void;
  readonly showThreadsButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly showChatButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly docIntelButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly exportSummaryRef?: RefObject<HTMLElement | null>;
}

export function WorkspaceToolbar({
  leftCollapsed,
  onToggleLeft,
  orientation,
  onSelectOrientation,
  chatCollapsed,
  onToggleChat,
  signedIn,
  activeThreadId,
  models,
  selectedModel,
  onSelectModel,
  reasoningEffort = "default",
  onSelectReasoningEffort,
  credits,
  importing,
  preparingGitSnapshot,
  docIntelOpen = false,
  onToggleDocIntel,
  onImportJsonFile,
  onPrepareGitSnapshot,
  onExportJson,
  workspaceError,
  onDismissError,
  showThreadsButtonRef,
  showChatButtonRef,
  docIntelButtonRef,
  exportSummaryRef: externalExportSummaryRef,
}: WorkspaceToolbarProps): ReactElement {
  const exportMenuRef = useRef<HTMLDetailsElement | null>(null);
  const internalExportSummaryRef = useRef<HTMLElement | null>(null);
  const exportSummaryRef = externalExportSummaryRef ?? internalExportSummaryRef;

  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      const menu = exportMenuRef.current;
      if (menu !== null && menu.open && event.target instanceof Node && !menu.contains(event.target)) {
        menu.open = false;
      }
    }
    function onKeyDown(event: KeyboardEvent): void {
      const menu = exportMenuRef.current;
      if (event.key === "Escape" && menu !== null && menu.open) {
        menu.open = false;
        exportSummaryRef.current?.focus();
      }
    }
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [exportSummaryRef]);

  function closeExportMenu(): void {
    if (exportMenuRef.current !== null) {
      exportMenuRef.current.open = false;
    }
    exportSummaryRef.current?.focus();
  }

  return (
    <>
      <div className="ws-toolbar">
        <div className="ws-toolbar-right">
          {leftCollapsed && (
            <button
              ref={showThreadsButtonRef}
              type="button"
              className="btn btn-sm"
              aria-expanded={false}
              onClick={onToggleLeft}
            >
              Show Threads
            </button>
          )}
          <div className="ws-seg" role="group" aria-label="Graph direction">
            <button
              type="button"
              className={`ws-seg-btn${orientation === "LR" ? " active" : ""}`}
              aria-pressed={orientation === "LR"}
              onClick={() => onSelectOrientation("LR")}
            >
              LR (Top Map)
            </button>
            <button
              type="button"
              className={`ws-seg-btn${orientation === "TD" ? " active" : ""}`}
              aria-pressed={orientation === "TD"}
              onClick={() => onSelectOrientation("TD")}
            >
              TD (Left Map)
            </button>
          </div>
          {chatCollapsed && (
            <button
              ref={showChatButtonRef}
              type="button"
              className="btn btn-sm"
              aria-expanded={false}
              onClick={onToggleChat}
            >
              Show Chat
            </button>
          )}
        </div>

        <div className="ws-toolbar-right">
          {signedIn && models.length > 0 && (
            <>
              <select
                className="text-input ws-model-select"
                value={selectedModel}
                onChange={(e) => {
                  const nextId = e.target.value;
                  onSelectModel(nextId);
                  try {
                    window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, nextId);
                  } catch {
                    // Ignore storage errors.
                  }
                }}
                aria-label="Chat model"
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName ?? m.id}
                  </option>
                ))}
              </select>
              {onSelectReasoningEffort !== undefined && (
                <select
                  className="text-input ws-model-select ws-effort-select"
                  value={normalizeReasoningEffortForModel(selectedModel, reasoningEffort)}
                  onChange={(e) =>
                    onSelectReasoningEffort(
                      normalizeReasoningEffortForModel(selectedModel, e.target.value),
                    )
                  }
                  aria-label="Reasoning effort"
                  title="Reasoning effort (default uses the model's built-in setting)"
                >
                  {getReasoningEffortOptions(selectedModel).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {signedIn && credits !== null && (
            <span className="tile-tag">
              {credits.byokSaved || getSessionByokKey().length > 0
                ? "BYOK active"
                : `credits: ${credits.percentUsed}% used`}
            </span>
          )}
          {signedIn && (
            <button
              ref={docIntelButtonRef}
              type="button"
              className="btn btn-sm"
              aria-expanded={docIntelOpen}
              onClick={onToggleDocIntel}
            >
              Doc AI
            </button>
          )}
          <details ref={exportMenuRef} className="ws-export-menu">
            <summary ref={exportSummaryRef} className="btn btn-sm btn-primary ws-export-summary">
              Export / Sync
            </summary>
            <div className="ws-export-menu-panel" role="region" aria-label="Export and sync actions">
              <button
                type="button"
                className="btn btn-sm ws-export-menu-item"
                onClick={() => {
                  onExportJson();
                  closeExportMenu();
                }}
              >
                Export JSON
              </button>
              {signedIn && (
                <>
                  <label
                    className={`btn btn-sm ws-import-label ws-export-menu-item${importing ? " is-disabled" : ""}`}
                  >
                    {importing ? "Importing..." : "Import JSON"}
                    <input
                      type="file"
                      className="sr-only"
                      accept=".json,application/json"
                      disabled={importing}
                      aria-label={
                        importing ? "Importing..., thread file" : "Import JSON, thread file"
                      }
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        closeExportMenu();
                        if (file !== undefined) {
                          void onImportJsonFile(file);
                        }
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-sm ws-export-menu-item"
                    disabled={activeThreadId === null || preparingGitSnapshot}
                    aria-label={
                      activeThreadId === null
                        ? "Git Snapshot (select or start a saved thread first)"
                        : "Prepare Git Snapshot"
                    }
                    title={
                      activeThreadId === null
                        ? "Select or start a saved thread to create a Git snapshot"
                        : "Create a branchable Git snapshot in Cloudflare Artifacts"
                    }
                    onClick={() => {
                      closeExportMenu();
                      void onPrepareGitSnapshot();
                    }}
                  >
                    {preparingGitSnapshot ? "Preparing..." : "Git Snapshot"}
                  </button>
                  {activeThreadId === null && (
                    <span className="ws-menu-hint">
                      Select or start a saved thread to create a Git snapshot.
                    </span>
                  )}
                </>
              )}
            </div>
          </details>
        </div>
      </div>

      {workspaceError !== null && (
        <div className="ws-error-banner" role="alert">
          <span>{workspaceError}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onDismissError}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}
