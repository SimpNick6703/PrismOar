import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseThreadDeletedResult } from "../../src/client/components/workspace/parsers.js";
import { ThreadSidebar } from "../../src/client/components/workspace/ThreadSidebar.js";

describe("thread deletion parser and sidebar control", () => {
  it("validates DELETE /api/threads/:id payload", () => {
    expect(parseThreadDeletedResult({ id: "thr_1", deleted: true })).toEqual({
      id: "thr_1",
      deleted: true,
    });
    expect(parseThreadDeletedResult({ id: "thr_1" })).toBeNull();
  });

  it("renders Delete button only for signed-in active thread with handler and zero inline styles", () => {
    const html = renderToStaticMarkup(
      createElement(ThreadSidebar, {
        signedIn: true,
        threads: [
          { id: "thr_1", title: "Math Notes", mode: "guided_chat", lastActivityAt: 1_700_000_000_000 },
        ],
        activeThreadId: "thr_1",
        starters: [],
        activeTopicTitle: "Math Notes",
        searchNote: null,
        exportStatus: null,
        renaming: false,
        renameError: null,
        deleting: false,
        deleteError: null,
        onNewThread: async () => {},
        onOpenThread: async () => {},
        onRenameThread: async () => true,
        onDeleteThread: async () => true,
        onSwitchStarter: () => {},
        onSearchTranscript: async () => {},
      }),
    );
    expect(html).toContain(">Delete<");
    expect(html).not.toContain("style=");

    const guestHtml = renderToStaticMarkup(
      createElement(ThreadSidebar, {
        signedIn: false,
        threads: [],
        activeThreadId: null,
        starters: [],
        activeTopicTitle: "Math Notes",
        searchNote: null,
        exportStatus: null,
        renaming: false,
        renameError: null,
        onNewThread: async () => {},
        onOpenThread: async () => {},
        onRenameThread: async () => true,
        onDeleteThread: async () => true,
        onSwitchStarter: () => {},
        onSearchTranscript: async () => {},
      }),
    );
    expect(guestHtml).not.toContain(">Delete<");
  });
});
