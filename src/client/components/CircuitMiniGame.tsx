import {
  Component,
  lazy,
  Suspense,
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
        <aside className="minigame-dock" aria-label="Board Duel unavailable">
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

  return (
    <>
      {!open && (
        <div className="minigame-dock">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setHasOpened(true);
              setOpen(true);
            }}
          >
            Board Duel
          </button>
        </div>
      )}
      {hasOpened && (
        <MiniGameErrorBoundary onReset={() => setOpen(false)}>
          <Suspense
            fallback={
              open ? (
                <aside className="minigame-dock" aria-label="Loading Board Duel">
                  <div className="minigame-card">
                    <p className="starter-meta" role="status" aria-live="polite">
                      Loading Board Duel...
                    </p>
                  </div>
                </aside>
              ) : null
            }
          >
            <LazyCircuitMiniGamePanel open={open} onHide={() => setOpen(false)} />
          </Suspense>
        </MiniGameErrorBoundary>
      )}
    </>
  );
}
