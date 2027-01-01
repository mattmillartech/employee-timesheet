import { useState, type JSX, type ReactNode } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { useSheet } from '@/contexts/SheetContext';
import { translateError } from '@/lib/errorMessages';
import { formatRetryStatus } from '@/lib/resilientFetch';

export type SheetStateGateProps = {
  children: ReactNode;
};

/**
 * Shared gate for pages that depend on SheetContext metadata (Dashboard, Entry).
 * Renders distinct status cards for `idle`, `provisioning`, `loading`, and `error`
 * so pages never flash empty-roster notices or trap users on dead-end screens.
 * Surfaces inline retry status and Cancel controls during `loading` and `provisioning`.
 */
export function SheetStateGate({ children }: SheetStateGateProps): JSX.Element {
  const {
    sheetId,
    status,
    error,
    retryStatus,
    cancelLoad,
    retry,
    retryLoad,
    createNewSheetForUser,
  } = useSheet();
  const [retrying, setRetrying] = useState(false);
  const [creating, setCreating] = useState(false);

  if (status === 'ready') {
    return <>{children}</>;
  }

  if (status === 'idle') {
    return (
      <section className="p-6 max-w-2xl mx-auto mt-6">
        <div className="rounded-xl border border-border bg-surface p-6 flex items-center gap-3 text-sm text-muted">
          <Loader2 className="w-4 h-4 animate-spin shrink-0 text-primary" aria-hidden />
          <p>Connecting to your Google Sheet…</p>
        </div>
      </section>
    );
  }

  if (status === 'provisioning') {
    return (
      <section className="p-6 max-w-2xl mx-auto mt-6">
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-border bg-surface p-6 space-y-3"
        >
          <div className="flex items-center gap-2.5">
            <Loader2 className="w-5 h-5 animate-spin shrink-0 text-primary" aria-hidden />
            <h2 className="text-base font-semibold text-fg">Setting up your Google Sheet…</h2>
          </div>
          <p className="text-sm text-muted">
            Searching your Google Drive or creating a new timesheet spreadsheet. This usually takes
            just a few seconds.
          </p>
          {retryStatus ? (
            <div className="flex flex-wrap items-center gap-3 text-sm text-muted pt-1">
              <span>{formatRetryStatus(retryStatus)}</span>
              {cancelLoad ? (
                <button
                  type="button"
                  onClick={cancelLoad}
                  className="rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface"
                >
                  Cancel
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
    );
  }

  if (status === 'loading') {
    return (
      <section className="p-6 max-w-2xl mx-auto mt-6">
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-border bg-surface p-6 space-y-3 text-sm text-muted"
        >
          <div className="flex items-center gap-3">
            <Loader2 className="w-4 h-4 animate-spin shrink-0 text-primary" aria-hidden />
            <p>Loading sheet data…</p>
          </div>
          {retryStatus ? (
            <div className="flex flex-wrap items-center gap-3">
              <span>{formatRetryStatus(retryStatus)}</span>
              {cancelLoad ? (
                <button
                  type="button"
                  onClick={cancelLoad}
                  className="rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface"
                >
                  Cancel
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
    );
  }

  const retryAction = retry ?? retryLoad;

  const handleRetry = async (): Promise<void> => {
    if (!retryAction) return;
    setRetrying(true);
    try {
      await retryAction();
    } finally {
      setRetrying(false);
    }
  };

  const handleCreateNewSheet = async (): Promise<void> => {
    if (!createNewSheetForUser) return;
    if (
      sheetId &&
      !window.confirm(
        'This will create a brand-new Google Sheet in your Drive and switch the app to use it. Your previous sheet will stay untouched. Continue?',
      )
    ) {
      return;
    }
    setCreating(true);
    try {
      await createNewSheetForUser();
      toast.success('New sheet created and now active.');
    } catch (err) {
      toast.error(translateError(err, 'sheet'));
    } finally {
      setCreating(false);
    }
  };

  return (
    <section className="p-6 max-w-2xl mx-auto mt-6">
      <div
        role="alert"
        aria-labelledby="sheet-error-heading"
        className="rounded-xl bg-surface border border-danger/50 overflow-hidden"
      >
        <div className="bg-danger/10 border-b border-danger/25 px-6 py-4 flex items-center gap-2.5">
          <AlertCircle className="w-5 h-5 text-danger shrink-0" aria-hidden />
          <h2 id="sheet-error-heading" className="text-base font-semibold text-danger">
            Couldn&apos;t load sheet
          </h2>
        </div>

        <div className="p-6 space-y-5">
          <p className="text-sm text-fg">
            {error ||
              'We could not reach your connected Google Sheet. Check your connection or verify your account has access.'}
          </p>

          {sheetId ? (
            <div className="bg-surface-2 border border-border rounded-lg px-4 py-2.5 flex items-center justify-between gap-4">
              <span className="text-xs font-medium text-muted shrink-0">Sheet ID</span>
              <code className="font-mono text-xs sm:text-sm text-fg truncate select-all">
                {sheetId}
              </code>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            {typeof retryAction === 'function' ? (
              <button
                type="button"
                onClick={() => void handleRetry()}
                disabled={retrying || creating}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary text-primary-fg px-4 py-2 text-sm font-medium hover:opacity-90 disabled:opacity-60 transition-opacity"
              >
                <RefreshCw className={`w-4 h-4 ${retrying ? 'animate-spin' : ''}`} aria-hidden />
                <span>{retrying ? 'Retrying…' : 'Retry'}</span>
              </button>
            ) : null}

            <Link
              to="/settings"
              className="inline-flex items-center rounded-lg border border-border bg-surface hover:bg-surface-2 text-fg px-4 py-2 text-sm font-medium transition-colors"
            >
              Open Settings
            </Link>

            {typeof createNewSheetForUser === 'function' ? (
              <button
                type="button"
                onClick={() => void handleCreateNewSheet()}
                disabled={retrying || creating}
                className="text-primary hover:underline text-sm font-medium px-2 py-2 disabled:opacity-60"
              >
                {creating ? 'Creating…' : 'Create a new sheet'}
              </button>
            ) : null}
          </div>

          <p className="text-xs text-muted pt-3 border-t border-border">
            Need to switch sheets? Paste a Google Sheets URL in Settings.
          </p>
        </div>
      </div>
    </section>
  );
}
