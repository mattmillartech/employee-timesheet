import { Component, type ErrorInfo, type JSX, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { AlertTriangle, RefreshCw } from 'lucide-react';

export type ErrorBoundaryProps = {
  children: ReactNode;
  onOpenSettings?: () => void;
  onReload?: () => void;
  resetKey?: string;
};

type ErrorBoundaryState = {
  error: Error | null;
};

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[error-boundary] Uncaught render error:', error, info.componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReload = (): void => {
    if (this.props.onReload) {
      this.setState({ error: null });
      this.props.onReload();
      return;
    }
    this.setState({ error: null });
    window.location.reload();
  };

  private handleOpenSettings = (): void => {
    if (this.props.onOpenSettings) {
      this.props.onOpenSettings();
      return;
    }
    window.location.assign('/settings');
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="min-h-[60vh] bg-bg text-fg font-sans flex items-start justify-center p-6 pt-12">
        <section
          role="alert"
          aria-labelledby="app-error-heading"
          className="w-full max-w-xl rounded-xl bg-surface border border-danger/50 overflow-hidden"
        >
          <div className="bg-danger/10 border-b border-danger/25 px-6 py-4 flex items-center gap-2.5">
            <AlertTriangle className="w-5 h-5 text-danger shrink-0" aria-hidden />
            <h1 id="app-error-heading" className="text-base font-semibold text-danger">
              Something went wrong
            </h1>
          </div>

          <div className="p-6 space-y-5">
            <p className="text-sm text-fg">
              An unexpected error interrupted this view. You can reload the view or open Settings to
              check your sheet and preferences.
            </p>

            {error.message ? (
              <div className="bg-surface-2 border border-border rounded-lg px-4 py-2.5">
                <code className="font-mono text-xs text-muted break-words">{error.message}</code>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={this.handleReload}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary text-primary-fg px-4 py-2 text-sm font-medium hover:opacity-90 transition-opacity"
              >
                <RefreshCw className="w-4 h-4" aria-hidden />
                <span>Reload view</span>
              </button>

              {this.props.onOpenSettings ? (
                <button
                  type="button"
                  onClick={this.handleOpenSettings}
                  className="inline-flex items-center rounded-lg border border-border bg-surface hover:bg-surface-2 text-fg px-4 py-2 text-sm font-medium transition-colors"
                >
                  Open Settings
                </button>
              ) : (
                <a
                  href="/settings"
                  className="inline-flex items-center rounded-lg border border-border bg-surface hover:bg-surface-2 text-fg px-4 py-2 text-sm font-medium transition-colors"
                >
                  Open Settings
                </a>
              )}
            </div>
          </div>
        </section>
      </div>
    );
  }
}

/**
 * Router-aware ErrorBoundary for use inside <BrowserRouter>.
 * Uses client-side navigation to /settings and resets automatically on route changes.
 */
export function RouteErrorBoundary({ children }: { children: ReactNode }): JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();

  return (
    <ErrorBoundary
      resetKey={`${location.pathname}${location.search}`}
      onReload={() => {
        // ErrorBoundary resets its own state before invoking onReload.
      }}
      onOpenSettings={() => {
        void navigate('/settings');
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
