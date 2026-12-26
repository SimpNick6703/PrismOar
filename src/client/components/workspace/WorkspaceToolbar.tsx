import type { ReactElement } from "react";
import type { CreditsSummary, ModelItem, Orientation } from "./types.js";

export interface WorkspaceToolbarProps {
  readonly leftCollapsed: boolean;
  readonly chatCollapsed: boolean;
  readonly orientation: Orientation;
  readonly signedIn: boolean;
  readonly models: readonly ModelItem[];
  readonly selectedModel: string;
  readonly credits: CreditsSummary | null;
  readonly onToggleLeft: () => void;
  readonly onToggleChat: () => void;
  readonly onSelectOrientation: (next: Orientation) => void;
  readonly onSelectModel: (modelId: string) => void;
  readonly onExportJson: () => void;
}

/**
 * Top workspace toolbar with sidebar/chat toggles, LR/TD orientation switch,
 * model selector, credit badge, and JSON export button.
 */
export function WorkspaceToolbar({
  leftCollapsed,
  chatCollapsed,
  orientation,
  signedIn,
  models,
  selectedModel,
  credits,
  onToggleLeft,
  onToggleChat,
  onSelectOrientation,
  onSelectModel,
  onExportJson,
}: WorkspaceToolbarProps): ReactElement {
  return (
    <div className="ws-toolbar">
      <div className="ws-toolbar-right">
        <button type="button" className="btn btn-sm" onClick={onToggleLeft}>
          {leftCollapsed ? "Show Threads" : "Hide Threads"}
        </button>
        <div className="ws-seg" role="group" aria-label="Graph direction">
          <button
            type="button"
            className={`ws-seg-btn${orientation === "LR" ? " active" : ""}`}
            onClick={() => onSelectOrientation("LR")}
          >
            LR (Top Map)
          </button>
          <button
            type="button"
            className={`ws-seg-btn${orientation === "TD" ? " active" : ""}`}
            onClick={() => onSelectOrientation("TD")}
          >
            TD (Left Map)
          </button>
        </div>
        <button type="button" className="btn btn-sm" onClick={onToggleChat}>
          {chatCollapsed ? "Show Chat" : "Hide Chat"}
        </button>
      </div>

      <div className="ws-toolbar-right">
        {signedIn && models.length > 0 && (
          <select
            className="text-input ws-model-select"
            value={selectedModel}
            onChange={(e) => onSelectModel(e.target.value)}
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
            {credits.byokSaved ? "BYOK active" : `credits: ${credits.percentUsed}% used`}
          </span>
        )}
        <button type="button" className="btn btn-sm btn-primary" onClick={onExportJson}>
          Export
        </button>
      </div>
    </div>
  );
}
