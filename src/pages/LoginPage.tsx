import type { JSX } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { ENV } from '@/lib/constants';

export function LoginPage(): JSX.Element {
  const { status, error, signIn, cancelSignIn } = useAuth();
  const configMissing = !ENV.googleClientId;

  return (
    <main className="min-h-screen flex items-center justify-center bg-bg text-fg font-sans px-4">
      <div className="max-w-md w-full px-6 py-10 rounded-2xl bg-surface border border-border shadow-sm space-y-6">
        <header className="space-y-2">
          <h1 className="text-2xl font-semibold">Employee Timesheet</h1>
          <p className="text-sm text-muted">
            Sign in with the authorized Google account to continue.
          </p>
        </header>

        {configMissing ? (
          <div className="p-4 rounded-md border border-danger/40 bg-danger/10 text-sm">
            <p className="font-medium text-danger">Sign-in unavailable</p>
            <p className="mt-1 text-fg/80">
              Google sign-in hasn&apos;t been configured for this app yet. Please contact your
              administrator for help.
            </p>
          </div>
        ) : null}

        <div className="space-y-2">
          <button
            type="button"
            onClick={signIn}
            disabled={status === 'signing-in' || configMissing}
            className="w-full inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-fg px-4 py-2.5 font-medium hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
          >
            {status === 'signing-in' ? 'Opening Google sign-in…' : 'Sign in with Google'}
          </button>

          {status === 'signing-in' ? (
            <button
              type="button"
              onClick={cancelSignIn}
              className="w-full inline-flex items-center justify-center rounded-md border border-border bg-surface-2 text-fg px-4 py-2 text-sm font-medium hover:bg-border transition-colors"
            >
              Cancel
            </button>
          ) : null}
        </div>

        {status === 'unauthorized' ? (
          <div className="p-4 rounded-md border border-danger/40 bg-danger/10 text-sm">
            <p className="font-medium text-danger">Access not authorized</p>
            <p className="mt-1 text-fg/80">
              This Google account does not have access to this timesheet. Please sign in with an
              authorized account or contact your administrator.
            </p>
          </div>
        ) : null}

        {status === 'error' && error ? (
          <div className="p-4 rounded-md border border-danger/40 bg-danger/10 text-sm">
            <p className="font-medium text-danger">Sign-in failed</p>
            <p className="mt-1 text-fg/80 break-words">{error}</p>
          </div>
        ) : null}

        {status === 'signed-out' && error ? (
          <div className="p-4 rounded-md border border-accent/40 bg-accent/10 text-sm">
            <p className="font-medium text-accent">
              {error.toLowerCase().includes('expired') ? 'Session expired' : 'Sign-in cancelled'}
            </p>
            <p className="mt-1 text-fg/80 break-words">{error}</p>
          </div>
        ) : null}
      </div>
    </main>
  );
}
