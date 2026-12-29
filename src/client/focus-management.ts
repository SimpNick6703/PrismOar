import { useCallback, useEffect, useRef, type RefObject } from "react";

export type DisclosureFocusIntent = "none" | "open-user" | "close-user" | "programmatic";

export type DisclosureFocusTarget = "panel" | "trigger" | null;

/**
 * Pure resolver determining which element should receive keyboard focus after a
 * disclosure open/close state transition. Programmatic and initial-mount
 * transitions return `null` so focus is never hijacked unexpectedly
 * (WCAG 2.2 SC 2.4.3 Focus Order).
 */
export function resolveDisclosureFocusTarget(
  open: boolean,
  intent: DisclosureFocusIntent,
): DisclosureFocusTarget {
  if (open && intent === "open-user") {
    return "panel";
  }
  if (!open && intent === "close-user") {
    return "trigger";
  }
  return null;
}

/**
 * Pure resolver for choosing the next focusable item index after removing a
 * row from a list. Returns `null` when the remaining list has fewer items than
 * `minFocusableCount` (for example, when only 1 admin remains and its Remove
 * button is disabled), signaling callers to focus a fallback control.
 */
export function resolveListRemovalFocusIndex(
  removedIndex: number,
  nextCount: number,
  minFocusableCount = 1,
): number | null {
  if (nextCount < minFocusableCount || nextCount <= 0) {
    return null;
  }
  if (removedIndex < 0) {
    return 0;
  }
  return Math.min(removedIndex, nextCount - 1);
}

/**
 * Pure Escape key handler for inline disclosures and alertdialogs.
 * Invokes `onDismiss` and optional `focusTarget` when `key === "Escape"`.
 */
export function handleEscapeKey(
  key: string,
  onDismiss: () => void,
  focusTarget?: () => void,
): boolean {
  if (key !== "Escape") {
    return false;
  }
  onDismiss();
  focusTarget?.();
  return true;
}

/**
 * Pure resolver choosing the initial focus target inside an opened popover
 * panel: prefers the first focusable interactive child, falling back to the
 * `tabIndex={-1}` panel container while content is loading or empty.
 */
export function resolvePopoverInitialFocusTarget<T>(
  firstFocusable: T | null | undefined,
  panelContainer: T | null | undefined,
): T | null {
  return firstFocusable ?? panelContainer ?? null;
}

/**
 * Pure resolver choosing where to restore keyboard focus when a popover closes:
 * prefers the captured invoking element while it remains connected in the DOM,
 * falling back to the header trigger button.
 */
export function resolvePopoverReturnFocusTarget<
  T extends { readonly isConnected: boolean },
>(invoker: T | null | undefined, fallback: T | null | undefined): T | null {
  if (invoker !== null && invoker !== undefined && invoker.isConnected) {
    return invoker;
  }
  if (fallback !== null && fallback !== undefined && fallback.isConnected) {
    return fallback;
  }
  return null;
}

/**
 * Captures the currently focused element when an external trigger opens a
 * popover, ignoring `document.body` and non-HTML elements.
 */
export function captureActiveInvokerElement(): HTMLElement | null {
  if (typeof document === "undefined") {
    return null;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) {
    return active;
  }
  return null;
}

const POPOVER_FOCUSABLE_SELECTOR =
  "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

export interface UsePopoverFocusOptions {
  readonly open: boolean;
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly contentKey?: string | number | undefined;
}

export interface UsePopoverFocusResult {
  readonly restoreFocus: () => void;
}

/**
 * Coordinates invoker-aware focus handoff into a popover panel on open (and
 * when async panel actions finish mounting) and restores focus to the connected
 * invoker (or fallback trigger) on Escape / keyboard dismissal.
 */
export function usePopoverFocus({
  open,
  panelRef,
  triggerRef,
  returnFocusRef,
  contentKey,
}: UsePopoverFocusOptions): UsePopoverFocusResult {
  const wasOpenRef = useRef(false);
  const capturedInvokerRef = useRef<HTMLElement | null>(null);
  const focusedPanelFallbackRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      capturedInvokerRef.current = null;
      focusedPanelFallbackRef.current = false;
      return;
    }

    const panel = panelRef.current;
    const firstFocusable =
      panel?.querySelector<HTMLElement>(POPOVER_FOCUSABLE_SELECTOR) ?? null;

    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      const invoker = returnFocusRef?.current ?? null;
      capturedInvokerRef.current =
        invoker !== null && invoker.isConnected ? invoker : null;

      const target = resolvePopoverInitialFocusTarget(firstFocusable, panel);
      focusedPanelFallbackRef.current = firstFocusable === null && target !== null;
      target?.focus();
      return;
    }

    if (
      focusedPanelFallbackRef.current &&
      firstFocusable !== null &&
      typeof document !== "undefined" &&
      (document.activeElement === panel || document.activeElement === document.body)
    ) {
      focusedPanelFallbackRef.current = false;
      firstFocusable.focus();
    }
  }, [open, contentKey, panelRef, returnFocusRef]);

  const restoreFocus = useCallback((): void => {
    const target = resolvePopoverReturnFocusTarget(
      capturedInvokerRef.current ?? returnFocusRef?.current ?? null,
      triggerRef.current,
    );
    capturedInvokerRef.current = null;
    target?.focus();
  }, [returnFocusRef, triggerRef]);

  return { restoreFocus };
}

export interface UseDisclosureFocusOptions {
  readonly open: boolean;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly panelFocusRef?: RefObject<HTMLElement | null>;
}

export interface UseDisclosureFocusResult {
  readonly markOpenFromUser: () => void;
  readonly markCloseFromUser: () => void;
  readonly markProgrammatic: () => void;
  readonly shouldAutoFocusPanel: boolean;
  readonly consumePanelAutoFocus: () => void;
}

/**
 * Coordinates focus transitions for a collapsible disclosure panel.
 * Suppresses focus on initial mount and programmatic state updates, while
 * restoring focus to `triggerRef` on user-initiated dismissal and optionally
 * focusing `panelFocusRef` on user-initiated open (including lazy Suspense mounts).
 */
export function useDisclosureFocus({
  open,
  triggerRef,
  panelFocusRef,
}: UseDisclosureFocusOptions): UseDisclosureFocusResult {
  const intentRef = useRef<DisclosureFocusIntent>("none");
  const pendingPanelFocusRef = useRef(false);

  const markOpenFromUser = useCallback((): void => {
    intentRef.current = "open-user";
    pendingPanelFocusRef.current = true;
  }, []);

  const markCloseFromUser = useCallback((): void => {
    intentRef.current = "close-user";
    pendingPanelFocusRef.current = false;
  }, []);

  const markProgrammatic = useCallback((): void => {
    intentRef.current = "programmatic";
    pendingPanelFocusRef.current = false;
  }, []);

  const consumePanelAutoFocus = useCallback((): void => {
    pendingPanelFocusRef.current = false;
    if (intentRef.current === "open-user") {
      intentRef.current = "none";
    }
  }, []);

  useEffect(() => {
    const target = resolveDisclosureFocusTarget(open, intentRef.current);
    if (target === "trigger") {
      intentRef.current = "none";
      pendingPanelFocusRef.current = false;
      triggerRef.current?.focus();
      return;
    }
    if (target === "panel") {
      if (panelFocusRef?.current !== null && panelFocusRef?.current !== undefined) {
        intentRef.current = "none";
        pendingPanelFocusRef.current = false;
        panelFocusRef.current.focus();
      }
      return;
    }
    if (intentRef.current === "programmatic") {
      intentRef.current = "none";
      pendingPanelFocusRef.current = false;
    }
  }, [open, panelFocusRef, triggerRef]);

  return {
    markOpenFromUser,
    markCloseFromUser,
    markProgrammatic,
    shouldAutoFocusPanel: open && pendingPanelFocusRef.current,
    consumePanelAutoFocus,
  };
}

export interface UsePairedToggleFocusOptions {
  readonly collapsed: boolean;
  readonly showButtonRef: RefObject<HTMLButtonElement | null>;
  readonly hideButtonRef: RefObject<HTMLButtonElement | null>;
}

export interface UsePairedToggleFocusResult {
  readonly markCollapsedByUser: () => void;
  readonly markExpandedByUser: () => void;
  readonly markProgrammaticChange: () => void;
}

/**
 * Coordinates focus handoff between a paired `Hide` button inside a collapsible
 * pane and a `Show` button in the toolbar so neither transition drops focus to `BODY`.
 */
export function usePairedToggleFocus({
  collapsed,
  showButtonRef,
  hideButtonRef,
}: UsePairedToggleFocusOptions): UsePairedToggleFocusResult {
  const intentRef = useRef<DisclosureFocusIntent>("none");

  const markCollapsedByUser = useCallback((): void => {
    intentRef.current = "close-user";
  }, []);

  const markExpandedByUser = useCallback((): void => {
    intentRef.current = "open-user";
  }, []);

  const markProgrammaticChange = useCallback((): void => {
    intentRef.current = "programmatic";
  }, []);

  useEffect(() => {
    const target = resolveDisclosureFocusTarget(!collapsed, intentRef.current);
    intentRef.current = "none";
    if (target === "trigger") {
      showButtonRef.current?.focus();
    } else if (target === "panel") {
      hideButtonRef.current?.focus();
    }
  }, [collapsed, hideButtonRef, showButtonRef]);

  return {
    markCollapsedByUser,
    markExpandedByUser,
    markProgrammaticChange,
  };
}

export interface UseAlertDialogFocusOptions {
  readonly open: boolean;
  readonly cancelButtonRef: RefObject<HTMLButtonElement | null>;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly onDismiss: () => void;
}

/**
 * Moves focus to the safe `Cancel` button when an inline `role="alertdialog"`
 * opens, and handles `Escape` dismissal returning focus to `triggerRef`.
 */
export function useAlertDialogFocus({
  open,
  cancelButtonRef,
  triggerRef,
  onDismiss,
}: UseAlertDialogFocusOptions): void {
  useEffect(() => {
    if (!open) {
      return;
    }
    cancelButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleEscapeKey(event.key, onDismiss, () => {
          queueMicrotask(() => {
            triggerRef.current?.focus();
          });
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, cancelButtonRef, triggerRef, onDismiss]);
}

export interface UseListRemovalFocusOptions {
  readonly itemKeys: readonly string[];
  readonly minFocusableCount?: number;
  readonly focusItemByKey: (key: string) => void;
  readonly focusFallback: () => void;
}

export interface UseListRemovalFocusResult {
  readonly recordRemoval: (removedKey: string, removedIndex: number) => void;
  readonly clearPendingRemoval: () => void;
}

/**
 * Restores keyboard focus to an adjacent list item (or fallback control) on the
 * render where a removed item key disappears from `itemKeys`.
 */
export function useListRemovalFocus({
  itemKeys,
  minFocusableCount = 1,
  focusItemByKey,
  focusFallback,
}: UseListRemovalFocusOptions): UseListRemovalFocusResult {
  const pendingRef = useRef<{ readonly key: string; readonly index: number } | null>(null);

  const recordRemoval = useCallback((removedKey: string, removedIndex: number): void => {
    pendingRef.current = { key: removedKey, index: removedIndex };
  }, []);

  const clearPendingRemoval = useCallback((): void => {
    pendingRef.current = null;
  }, []);

  useEffect(() => {
    const pending = pendingRef.current;
    if (pending === null) {
      return;
    }
    if (itemKeys.includes(pending.key)) {
      return;
    }
    pendingRef.current = null;
    const targetIndex = resolveListRemovalFocusIndex(
      pending.index,
      itemKeys.length,
      minFocusableCount,
    );
    if (targetIndex === null) {
      focusFallback();
      return;
    }
    const targetKey = itemKeys[targetIndex];
    if (targetKey !== undefined) {
      focusItemByKey(targetKey);
    } else {
      focusFallback();
    }
  }, [itemKeys, minFocusableCount, focusItemByKey, focusFallback]);

  return { recordRemoval, clearPendingRemoval };
}

/**
 * Pure resolver determining whether keyboard focus should move to the main
 * landmark after a route render. Returns `false` on initial mount
 * (`previousRoute === null`) and when the route is unchanged so the skip link
 * remains first in Tab order on initial page load (WCAG 2.2 SC 2.4.3).
 */
export function shouldMoveFocusOnRouteChange(
  previousRoute: string | null,
  nextRoute: string,
): boolean {
  return previousRoute !== null && previousRoute !== nextRoute;
}

/**
 * Moves keyboard focus to `<main id="main-content" tabIndex={-1}>` when the
 * active client-side route changes after initial mount. Skips initial page
 * load so browser focus stays at document start and the skip link remains
 * first in Tab order (WCAG 2.2 SC 2.4.3).
 */
export function useRouteFocus(
  route: string,
  mainRef: RefObject<HTMLElement | null>,
): void {
  const previousRouteRef = useRef<string | null>(null);

  useEffect(() => {
    const previousRoute = previousRouteRef.current;
    previousRouteRef.current = route;
    if (shouldMoveFocusOnRouteChange(previousRoute, route)) {
      mainRef.current?.focus();
    }
  }, [route, mainRef]);
}
