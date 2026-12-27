import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { computeSplitDiff } from "../../shared/line-diff.js";
import { PanelHeader } from "./PanelHeader.js";
import { ScrollableRegion } from "./ScrollableRegion.js";

const DEFAULT_LEFT = `<role>
You are a concise technical mentor guiding a learner through a decision graph.
</role>

<constraints>
- Keep replies concise and actionable.
- Reference active graph node IDs when relevant.
- Never fabricate logs, metrics, or citations.
- Ask at most one next-step question.
</constraints>

<context>
{{active_node_context}}
{{compaction_summary}}
</context>

<output_format>
Respond in clean Markdown.
</output_format>`;

const DEFAULT_RIGHT = `<role>
You are a concise technical mentor guiding a learner through a decision graph.
</role>

<constraints>
- Keep replies concise, objective, and actionable.
- Reference active graph node IDs when relevant.
- Never fabricate logs, metrics, or citations.
- Ask at most one focused next-step question.
- Cite confidence calibration when comparing branches.
</constraints>

<context>
{{active_node_context}}
{{compaction_summary}}
</context>

<output_format>
Respond in clean Markdown.
</output_format>`;

const ESTIMATED_ROW_HEIGHT_PX = 24;
const DIFF_VIEWPORT_HEIGHT_PX = 520;
const DIFF_OVERSCAN_ROWS = 12;
const DIFF_VIRTUALIZE_THRESHOLD = 80;

export interface DiffRowWindow {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
  readonly virtualized: boolean;
}

/**
 * Computes the visible slice and spacer heights for windowed rendering of large diff tables.
 */
export function computeDiffWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight = DIFF_VIEWPORT_HEIGHT_PX,
): DiffRowWindow {
  if (totalRows <= DIFF_VIRTUALIZE_THRESHOLD) {
    return {
      startIndex: 0,
      endIndex: totalRows,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      virtualized: false,
    };
  }
  const safeScrollTop = Math.max(0, scrollTop);
  const visibleCount = Math.ceil(viewportHeight / ESTIMATED_ROW_HEIGHT_PX) + DIFF_OVERSCAN_ROWS * 2;
  const maxStart = Math.max(0, totalRows - visibleCount);
  const rawStart = Math.max(0, Math.floor(safeScrollTop / ESTIMATED_ROW_HEIGHT_PX) - DIFF_OVERSCAN_ROWS);
  const startIndex = Math.min(rawStart, maxStart);
  const endIndex = Math.min(totalRows, startIndex + visibleCount);

  return {
    startIndex,
    endIndex,
    topSpacerPx: startIndex * ESTIMATED_ROW_HEIGHT_PX,
    bottomSpacerPx: (totalRows - endIndex) * ESTIMATED_ROW_HEIGHT_PX,
    virtualized: true,
  };
}

/**
 * Interactive GitHub-style side-by-side split diff viewer powered by src/shared/line-diff.ts.
 * Includes a "Hide unchanged lines" toggle matching the Admin Prompts console spec,
 * deferred diff recomputation, and windowed row rendering for large prompts.
 *
 * Example:
 * ```tsx
 * <SplitDiffDemo />
 * ```
 */
export function SplitDiffDemo(): ReactElement {
  const [leftText, setLeftText] = useState(DEFAULT_LEFT);
  const [rightText, setRightText] = useState(DEFAULT_RIGHT);
  const [hideUnchanged, setHideUnchanged] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const deferredLeftText = useDeferredValue(leftText);
  const deferredRightText = useDeferredValue(rightText);

  const diff = useMemo(
    () =>
      computeSplitDiff(deferredLeftText, deferredRightText, {
        hideUnchanged,
        contextLines: 2,
      }),
    [deferredLeftText, deferredRightText, hideUnchanged],
  );

  useEffect(() => {
    if (scrollContainerRef.current !== null) {
      scrollContainerRef.current.scrollTop = 0;
    }
    setScrollTop(0);
  }, [hideUnchanged, diff.rows.length]);

  const rowWindow = useMemo(
    () => computeDiffWindow(diff.rows.length, scrollTop),
    [diff.rows.length, scrollTop],
  );
  const visibleRows = rowWindow.virtualized
    ? diff.rows.slice(rowWindow.startIndex, rowWindow.endIndex)
    : diff.rows;

  return (
    <section>
      <div className="section-title">
        <h1>Prompt Split Diff Viewer</h1>
        <div className="hero-actions">
          <span className="starter-meta">{diff.changedCount} changed lines</span>
          <button
            type="button"
            className={`btn btn-sm${hideUnchanged ? " btn-primary" : ""}`}
            aria-pressed={hideUnchanged}
            onClick={() => setHideUnchanged((prev) => !prev)}
          >
            Hide unchanged lines
          </button>
        </div>
      </div>

      <div className="panel">
        <PanelHeader title="Markdown + XML Role Tags (Client-Side Diff · 0 ms Worker CPU)">
          <span className="tile-tag">split view</span>
        </PanelHeader>
        <div className="panel-body">
          <div className="diff-editors">
            <label>
              <div className="starter-meta diff-editor-label">
                Version 1 (base)
              </div>
              <textarea
                className="text-area"
                value={leftText}
                onChange={(e) => setLeftText(e.target.value)}
              />
            </label>
            <label>
              <div className="starter-meta diff-editor-label">
                Version 2 (draft)
              </div>
              <textarea
                className="text-area"
                value={rightText}
                onChange={(e) => setRightText(e.target.value)}
              />
            </label>
          </div>

          <ScrollableRegion
            ref={scrollContainerRef}
            className="diff-table-scroll"
            role="region"
            label="Prompt split diff table"
            onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          >
            <table className="diff-table">
              <caption className="sr-only">Side-by-side prompt revision comparison</caption>
              <thead>
                <tr>
                  <th scope="col" className="diff-ln">
                    V1
                  </th>
                  <th scope="col">Version 1 (base)</th>
                  <th scope="col" className="diff-ln">
                    V2
                  </th>
                  <th scope="col">Version 2 (draft)</th>
                </tr>
              </thead>
              <tbody>
                {rowWindow.topSpacerPx > 0 && (
                  <tr aria-hidden="true" className="diff-spacer">
                    <td colSpan={4}>
                      <svg
                        className="diff-spacer-svg"
                        width={1}
                        height={rowWindow.topSpacerPx}
                        aria-hidden="true"
                      />
                    </td>
                  </tr>
                )}
                {visibleRows.map((row, offset) => {
                  const idx = rowWindow.startIndex + offset;
                  if (row.kind === "collapsed") {
                    return (
                      <tr key={`col-${idx}`} className="diff-row-collapsed">
                        <td colSpan={4}>
                          ... {row.hiddenCount ?? 0} unchanged lines hidden ...
                        </td>
                      </tr>
                    );
                  }
                  const cls =
                    row.kind === "add"
                      ? "diff-row-add"
                      : row.kind === "remove"
                        ? "diff-row-remove"
                        : row.kind === "change"
                          ? "diff-row-change"
                          : "";
                  return (
                    <tr key={`row-${idx}`} className={cls}>
                      <td className="diff-ln">{row.leftLine ?? ""}</td>
                      <td>
                        {row.kind === "remove" && (
                          <>
                            <span className="diff-marker diff-marker-remove" aria-hidden="true">
                              -
                            </span>
                            <span className="sr-only">Removed: </span>
                          </>
                        )}
                        {row.kind === "change" && (
                          <>
                            <span className="diff-marker diff-marker-change" aria-hidden="true">
                              ~
                            </span>
                            <span className="sr-only">Changed: </span>
                          </>
                        )}
                        {row.leftText}
                      </td>
                      <td className="diff-ln">{row.rightLine ?? ""}</td>
                      <td>
                        {row.kind === "add" && (
                          <>
                            <span className="diff-marker diff-marker-add" aria-hidden="true">
                              +
                            </span>
                            <span className="sr-only">Added: </span>
                          </>
                        )}
                        {row.kind === "change" && (
                          <>
                            <span className="diff-marker diff-marker-change" aria-hidden="true">
                              ~
                            </span>
                            <span className="sr-only">Changed: </span>
                          </>
                        )}
                        {row.rightText}
                      </td>
                    </tr>
                  );
                })}
                {rowWindow.bottomSpacerPx > 0 && (
                  <tr aria-hidden="true" className="diff-spacer">
                    <td colSpan={4}>
                      <svg
                        className="diff-spacer-svg"
                        width={1}
                        height={rowWindow.bottomSpacerPx}
                        aria-hidden="true"
                      />
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </ScrollableRegion>
        </div>
      </div>
    </section>
  );
}
