import { memo, useState, type FormEvent, type ReactElement } from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import type { ThreadSummary } from "./parsers.js";

interface TranscriptSearchFormProps {
  readonly onSearch: (query: string) => Promise<void>;
}

const TranscriptSearchForm = memo(function TranscriptSearchForm({
  onSearch,
}: TranscriptSearchFormProps): ReactElement {
  const [searchQuery, setSearchQuery] = useState("");

  function handleFormSubmit(e: FormEvent): void {
    e.preventDefault();
    void onSearch(searchQuery);
  }

  return (
    <form className="compose-row" onSubmit={handleFormSubmit}>
      <input
        type="text"
        className="text-input"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="Search..."
        aria-label="Search transcript"
      />
      <button type="submit" className="btn btn-sm">
        Go
      </button>
    </form>
  );
});

export interface ThreadSidebarProps {
  readonly signedIn: boolean;
  readonly threads: readonly ThreadSummary[];
  readonly activeThreadId: string | null;
  readonly starters: readonly CartridgeBundle[];
  readonly activeTopicTitle: string;
  readonly searchNote: string | null;
  readonly exportStatus: string | null;
  readonly onNewThread: () => Promise<void>;
  readonly onOpenThread: (threadId: string) => Promise<void>;
  readonly onSwitchStarter: (bundle: CartridgeBundle) => void;
  readonly onSearchTranscript: (query: string) => Promise<void>;
}

export function ThreadSidebar({
  signedIn,
  threads,
  activeThreadId,
  starters,
  activeTopicTitle,
  searchNote,
  exportStatus,
  onNewThread,
  onOpenThread,
  onSwitchStarter,
  onSearchTranscript,
}: ThreadSidebarProps): ReactElement {
  return (
    <aside className="ws-col ws-sidebar">
      <div className="panel">
        <div className="panel-body">
          <div className="starter-meta">THREADS</div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => void onNewThread()}
          >
            + New Path
          </button>
          <div className="ws-list">
            {signedIn && threads.length > 0
              ? threads.slice(0, 8).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`ws-thread-item${activeThreadId === t.id ? " active" : ""}`}
                    aria-current={activeThreadId === t.id ? "true" : undefined}
                    onClick={() => void onOpenThread(t.id)}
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
                    aria-current={activeTopicTitle === s.title ? "true" : undefined}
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
          <TranscriptSearchForm onSearch={onSearchTranscript} />
          <span className="starter-meta" role="status" aria-live="polite">
            {searchNote ?? ""}
          </span>
          <span
            className={exportStatus !== null ? "tile-tag" : "sr-only"}
            role="status"
            aria-live="polite"
          >
            {exportStatus ?? ""}
          </span>
        </div>
      </div>
    </aside>
  );
}
