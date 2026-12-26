import type { FormEvent, ReactElement } from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import type { ThreadSummary } from "./types.js";

export interface ThreadSidebarProps {
  readonly signedIn: boolean;
  readonly threads: readonly ThreadSummary[];
  readonly starters: readonly CartridgeBundle[];
  readonly activeThreadId: string | null;
  readonly activeTopicTitle: string;
  readonly searchQuery: string;
  readonly searchNote: string | null;
  readonly exportStatus: string | null;
  readonly onNewThread: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onSwitchStarter: (bundle: CartridgeBundle) => void;
  readonly onChangeSearchQuery: (value: string) => void;
  readonly onSearchTranscript: (e: FormEvent) => void;
}

/**
 * Left workspace sidebar showing saved threads or starter bundles and FTS5 search.
 */
export function ThreadSidebar({
  signedIn,
  threads,
  starters,
  activeThreadId,
  activeTopicTitle,
  searchQuery,
  searchNote,
  exportStatus,
  onNewThread,
  onOpenThread,
  onSwitchStarter,
  onChangeSearchQuery,
  onSearchTranscript,
}: ThreadSidebarProps): ReactElement {
  return (
    <aside className="ws-col ws-sidebar">
      <div className="panel">
        <div className="panel-body">
          <div className="starter-meta">THREADS</div>
          <button type="button" className="btn btn-sm btn-primary" onClick={onNewThread}>
            + New Path
          </button>
          <div className="ws-list">
            {signedIn && threads.length > 0
              ? threads.slice(0, 8).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`ws-thread-item${activeThreadId === t.id ? " active" : ""}`}
                    onClick={() => onOpenThread(t.id)}
                  >
                    <strong>{t.title}</strong>
                    <span className="starter-meta">{formatLocalDateTime(t.lastActivityAt)}</span>
                  </button>
                ))
              : starters.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`ws-thread-item${activeTopicTitle === s.title ? " active" : ""}`}
                    onClick={() => onSwitchStarter(s)}
                  >
                    <strong>{s.title}</strong>
                    <span className="starter-meta">{s.mode}</span>
                  </button>
                ))}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-body">
          <div className="starter-meta">SEARCH (FTS5)</div>
          <form className="compose-row" onSubmit={onSearchTranscript}>
            <input
              type="text"
              className="text-input"
              value={searchQuery}
              onChange={(e) => onChangeSearchQuery(e.target.value)}
              placeholder="Search..."
              aria-label="Search transcript"
            />
            <button type="submit" className="btn btn-sm">
              Go
            </button>
          </form>
          {searchNote !== null && <span className="starter-meta">{searchNote}</span>}
          {exportStatus !== null && <span className="tile-tag">{exportStatus}</span>}
        </div>
      </div>
    </aside>
  );
}
