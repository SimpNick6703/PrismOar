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
import { useDisclosureFocus } from "../focus-management.js";
import { LiveAnnouncer } from "./LiveAnnouncer.js";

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
        <div
          role="group"
          id="board-duel-panel"
          className="minigame-popover"
          aria-label="Board Duel unavailable"
        >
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
            <p className="starter-meta">
              <LiveAnnouncer tone="assertive" message="Could not load Board Duel. Please retry." />
            </p>
          </div>
        </div>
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
 * viewports when `defaultOpenOnDesktop` is set without stealing initial focus)
 * and lazily loads on open.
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
  const [autoFocusOnOpen, setAutoFocusOnOpen] = useState(false);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const {
    markOpenFromUser,
    markCloseFromUser,
    markProgrammatic,
    consumePanelAutoFocus,
  } = useDisclosureFocus({
    open,
    triggerRef: launcherRef,
  });

  useEffect(() => {
    if (defaultOpenOnDesktop && typeof window !== "undefined" && window.innerWidth >= 1220) {
      markProgrammatic();
      setAutoFocusOnOpen(false);
      setHasOpened(true);
      setOpen(true);
    }
  }, [defaultOpenOnDesktop, markProgrammatic]);

  const handleHide = useCallback(
    (returnFocus: boolean): void => {
      setAutoFocusOnOpen(false);
      if (returnFocus) {
        markCloseFromUser();
      } else {
        markProgrammatic();
      }
      setOpen(false);
    },
    [markCloseFromUser, markProgrammatic],
  );

  const handleOpenFocusConsumed = useCallback((): void => {
    setAutoFocusOnOpen(false);
    consumePanelAutoFocus();
  }, [consumePanelAutoFocus]);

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
          setHasOpened(true);
          setOpen((prev) => {
            const nextOpen = !prev;
            if (nextOpen) {
              markOpenFromUser();
              setAutoFocusOnOpen(true);
            } else {
              markProgrammatic();
              setAutoFocusOnOpen(false);
            }
            return nextOpen;
          });
        }}
      >
        Board Duel
      </button>
      {hasOpened && (
        <MiniGameErrorBoundary onReset={() => handleHide(true)}>
          <Suspense
            fallback={
              open ? (
                <div
                  role="group"
                  id="board-duel-panel"
                  className="minigame-popover"
                  aria-label="Loading Board Duel"
                >
                  <div className="minigame-card">
                    <p className="starter-meta" role="status" aria-live="polite">
                      Loading Board Duel...
                    </p>
                  </div>
                </div>
              ) : null
            }
          >
            <LazyCircuitMiniGamePanel
              open={open}
              autoFocusOnOpen={autoFocusOnOpen}
              onOpenFocusConsumed={handleOpenFocusConsumed}
              onHide={handleHide}
            />
          </Suspense>
        </MiniGameErrorBoundary>
      )}
    </div>
  );
}
