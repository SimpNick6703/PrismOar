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
        <aside id="board-duel-panel" className="minigame-dock" aria-label="Board Duel unavailable">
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

/**
 * Optional 100% client-side AI-only 3x3 adjacent alignment duel.
 * Renders only the lightweight collapsed dock button initially and lazily
 * loads the expanded board and minigame logic on first click.
 *
 * Example:
 * ```tsx
 * <CircuitMiniGame />
 * ```
 */
export function CircuitMiniGame(): ReactElement {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const hasInteractedRef = useRef(false);
  const returnFocusRef = useRef(false);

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
    <>
      {!open && (
        <div className="minigame-dock">
          <button
            ref={launcherRef}
            type="button"
            className="btn btn-sm"
            aria-expanded={false}
            aria-controls="board-duel-panel"
            onClick={() => {
              hasInteractedRef.current = true;
              setHasOpened(true);
              setOpen(true);
            }}
          >
            Board Duel
          </button>
        </div>
      )}
      {hasOpened && (
        <MiniGameErrorBoundary onReset={() => handleHide(true)}>
          <Suspense
            fallback={
              open ? (
                <aside
                  id="board-duel-panel"
                  className="minigame-dock"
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
    </>
  );
}
