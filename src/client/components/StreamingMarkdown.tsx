import { memo, useRef, type ReactElement } from "react";
import {
  advanceStreamingMarkdownState,
  type StreamingMarkdownState,
} from "./markdown/streaming-blocks.js";
import { MemoMarkdownBlock, renderMarkdownBlock } from "./SafeMarkdown.js";

export interface StreamingMarkdownProps {
  readonly replyId: string;
  readonly text: string;
}

/**
 * Incremental XSS-safe streaming Markdown renderer (zero dangerouslySetInnerHTML).
 * Parses confirmed completed blocks once into memoized `MemoMarkdownBlock` nodes
 * and re-parses only the active trailing block on each streamed frame, producing
 * identical final DOM markup to `SafeMarkdown`.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  replyId,
  text,
}: StreamingMarkdownProps): ReactElement {
  const stateRef = useRef<StreamingMarkdownState | null>(null);
  const nextState = advanceStreamingMarkdownState(stateRef.current, replyId, text);
  stateRef.current = nextState;

  const baseIdx = nextState.completedBlocks.length;
  return (
    <div className="md-prose">
      {nextState.completedBlocks.map((entry) => (
        <MemoMarkdownBlock key={entry.id} block={entry.block} blockIndex={entry.index} />
      ))}
      {nextState.activeBlocks.map((block, offset) =>
        renderMarkdownBlock(block, baseIdx + offset),
      )}
    </div>
  );
});
