import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from "react";

const LazyCircuitMiniGamePanel = lazy(() =>
  import("./CircuitMiniGamePanel.js").then((mod) => ({ default: mod.CircuitMiniGamePanel })),
);

interface MiniGameErrorBoundaryProps {
  readonly onReset: () => void;
  readonly children: ReactNode;
}

interface MiniGameErrorBoundaryState {
  readonly hasError: boolean;
}

class MiniGameErrorBoundary extends Component<
  MiniGameErrorBoundaryProps,
  MiniGameErrorBoundaryState
> {
  public override state: MiniGameErrorBoundaryState = { hasError: false };

  public static getDerivedStateFromError(): MiniGameErrorBoundaryState {
    return { hasError: true };
  }

  public override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled gracefully by fallback UI.
  }

  public override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <aside id="board-duel-panel" className="minigame-popover" aria-label="Board Duel unavailable">
          <div className="minigame-card">
            <div className="tile-head">
              <span className="tile-tag">vs ai</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  this.setState({ hasError: false });
                  this.props.onReset();
                }}
              >
                Close
              </button>
            </div>
            <p className="starter-meta">Could not load Board Duel. Please retry.</p>
          </div>
        </aside>
      );
    }
    return this.props.children;
  }
}

export interface CircuitMiniGameProps {
  readonly defaultOpenOnDesktop?: boolean;
}

/**
 * Optional 100% client-side AI-only 3x3 adjacent alignment duel.
 * Mounts inside the Overview right rail (auto-expanding on wide desktop
 * viewports when `defaultOpenOnDesktop` is set) and lazily loads on open.
 *
 * Example:
 * ```tsx
 * <CircuitMiniGame defaultOpenOnDesktop />
 * ```
 */
export function CircuitMiniGame({
  defaultOpenOnDesktop = false,
}: CircuitMiniGameProps = {}): ReactElement {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const hasInteractedRef = useRef(false);
  const returnFocusRef = useRef(false);

  useEffect(() => {
    if (defaultOpenOnDesktop && typeof window !== "undefined" && window.innerWidth >= 1220) {
      setHasOpened(true);
      setOpen(true);
    }
  }, [defaultOpenOnDesktop]);

  useEffect(() => {
    if (!hasInteractedRef.current) {
      return;
    }
    if (!open && returnFocusRef.current) {
      returnFocusRef.current = false;
      launcherRef.current?.focus();
    }
  }, [open]);

  const handleHide = useCallback((returnFocus: boolean): void => {
    returnFocusRef.current = returnFocus;
    setOpen(false);
  }, []);

  return (
    <div className="minigame-anchor">
      <button
        ref={launcherRef}
        type="button"
        className="btn btn-sm duel-trigger"
        aria-expanded={open}
        aria-controls="board-duel-panel"
        title="Play a quick local 3x3 duel vs AI"
        onClick={() => {
          hasInteractedRef.current = true;
          setHasOpened(true);
          setOpen((prev) => !prev);
        }}
      >
        Board Duel
      </button>
      {hasOpened && (
        <MiniGameErrorBoundary onReset={() => handleHide(true)}>
          <Suspense
            fallback={
              open ? (
                <aside
                  id="board-duel-panel"
                  className="minigame-popover"
                  aria-label="Loading Board Duel"
                >
                  <div className="minigame-card">
                    <p className="starter-meta" role="status" aria-live="polite">
                      Loading Board Duel...
                    </p>
                  </div>
                </aside>
              ) : null
            }
          >
            <LazyCircuitMiniGamePanel open={open} onHide={handleHide} />
          </Suspense>
        </MiniGameErrorBoundary>
      )}
    </div>
  );
}
