import { Component, type ErrorInfo, type ReactNode } from "react";

interface RouteErrorBoundaryProps {
  readonly resetKey: string;
  readonly children: ReactNode;
}

interface RouteErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Error boundary isolating lazy-loaded route chunks with automatic reset on route change.
 */
export class RouteErrorBoundary extends Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  public override state: RouteErrorBoundaryState = { hasError: false };

  public static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  public override componentDidUpdate(prevProps: RouteErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  public override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled gracefully by fallback UI.
  }

  public override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="panel" role="alert">
          <div className="panel-body">
            <p className="starter-meta">
              Could not load this view. A new deployment may be available or the network request failed.
            </p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => this.setState({ hasError: false })}
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
