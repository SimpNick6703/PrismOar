import { useCallback, useId, useRef, type KeyboardEvent } from "react";

/**
 * Pure keyboard navigation resolver for horizontal ARIA tablists
 * (WCAG 2.2 SC 2.1.1, Techniques G202 and G90).
 * Supports ArrowRight, ArrowLeft (with wrap-around), Home, and End.
 */
export function resolveNextTabIndex(
  currentIndex: number,
  key: string,
  count: number,
): number | null {
  if (count <= 0) {
    return null;
  }
  if (key === "ArrowRight") {
    return (currentIndex + 1) % count;
  }
  if (key === "ArrowLeft") {
    return (currentIndex - 1 + count) % count;
  }
  if (key === "Home") {
    return 0;
  }
  if (key === "End") {
    return count - 1;
  }
  return null;
}

export interface AccessibleTabProps {
  readonly id: string;
  readonly role: "tab";
  readonly "aria-selected": boolean;
  readonly "aria-controls": string;
  readonly tabIndex: 0 | -1;
  readonly ref: (el: HTMLButtonElement | null) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

export interface AccessibleTabPanelProps {
  readonly id: string;
  readonly role: "tabpanel";
  readonly "aria-labelledby": string;
  readonly tabIndex: 0;
}

export interface UseAccessibleTabsOptions {
  readonly count: number;
  readonly activeIndex: number;
  readonly onSelectIndex: (index: number) => void;
}

export interface UseAccessibleTabsResult {
  readonly panelId: string;
  readonly getTabId: (index: number) => string;
  readonly getTabProps: (index: number) => AccessibleTabProps;
  readonly getTabPanelProps: () => AccessibleTabPanelProps;
}

/**
 * Reusable ARIA tablist/tabpanel hook generating deterministic `useId()` pairs
 * for `aria-controls` and `aria-labelledby`, roving `tabIndex`, focusable
 * `role="tabpanel"`, and ArrowLeft/ArrowRight/Home/End keyboard navigation.
 */
export function useAccessibleTabs({
  count,
  activeIndex,
  onSelectIndex,
}: UseAccessibleTabsOptions): UseAccessibleTabsResult {
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelId = `${baseId}-panel`;

  const getTabId = useCallback((index: number): string => `${baseId}-tab-${index}`, [baseId]);

  const handleKeyDown = useCallback(
    (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
      const nextIndex = resolveNextTabIndex(index, event.key, count);
      if (nextIndex === null) {
        return;
      }
      event.preventDefault();
      onSelectIndex(nextIndex);
      tabRefs.current[nextIndex]?.focus();
    },
    [count, onSelectIndex],
  );

  const safeActiveIndex = count > 0 ? Math.max(0, Math.min(activeIndex, count - 1)) : 0;

  const getTabProps = useCallback(
    (index: number): AccessibleTabProps => {
      const selected = index === safeActiveIndex;
      return {
        id: getTabId(index),
        role: "tab",
        "aria-selected": selected,
        "aria-controls": panelId,
        tabIndex: selected ? 0 : -1,
        ref: (el: HTMLButtonElement | null) => {
          tabRefs.current[index] = el;
        },
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => handleKeyDown(index, event),
      };
    },
    [getTabId, handleKeyDown, panelId, safeActiveIndex],
  );

  const getTabPanelProps = useCallback(
    (): AccessibleTabPanelProps => ({
      id: panelId,
      role: "tabpanel",
      "aria-labelledby": getTabId(safeActiveIndex),
      tabIndex: 0,
    }),
    [getTabId, panelId, safeActiveIndex],
  );

  return {
    panelId,
    getTabId,
    getTabProps,
    getTabPanelProps,
  };
}
