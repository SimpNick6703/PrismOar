import type { ReactElement } from "react";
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
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
  readonly onSelectModel: (modelId: string) => void;
  readonly credits: CreditsSummary | null;
  readonly onExportJson: () => void;
  readonly workspaceError: string | null;
  readonly onDismissError: () => void;
}

export function WorkspaceToolbar({
  leftCollapsed,
  onToggleLeft,
  orientation,
  onSelectOrientation,
  chatCollapsed,
  onToggleChat,
  signedIn,
  models,
  selectedModel,
  onSelectModel,
  credits,
  onExportJson,
  workspaceError,
  onDismissError,
}: WorkspaceToolbarProps): ReactElement {
  return (
    <>
      <div className="ws-toolbar">
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!leftCollapsed}
            onClick={onToggleLeft}
          >
            {leftCollapsed ? "Show Threads" : "Hide Threads"}
          </button>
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
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!chatCollapsed}
            onClick={onToggleChat}
          >
            {chatCollapsed ? "Show Chat" : "Hide Chat"}
          </button>
        </div>

        <div className="ws-toolbar-right">
          {signedIn && models.length > 0 && (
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
          )}
          {signedIn && credits !== null && (
            <span className="tile-tag">
              {credits.byokSaved || getSessionByokKey().length > 0
                ? "BYOK active"
                : `credits: ${credits.percentUsed}% used`}
            </span>
          )}
          <button type="button" className="btn btn-sm btn-primary" onClick={onExportJson}>
            Export
          </button>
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
