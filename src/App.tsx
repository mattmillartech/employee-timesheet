import { lazy, Suspense, useEffect, type JSX } from 'react';
import { Routes, Route, Navigate } from 'react-router';
import { Toaster } from 'sonner';
import { useAuth } from './contexts/AuthContext';
import { AppShell } from './components/layout/AppShell';
import { RouteErrorBoundary } from './components/ui/ErrorBoundary';
import { hasPendingEntryWrites } from './lib/entryDraftStore';

const LoginPage = lazy(() =>
  import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })),
);
const DashboardPage = lazy(() =>
  import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage })),
);
const EntryPage = lazy(() =>
  import('./pages/EntryPage').then((m) => ({ default: m.EntryPage })),
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })),
);

const fullScreenLoadingFallback = (
  <main className="min-h-screen bg-bg text-fg flex items-center justify-center font-sans">
    <p className="text-muted">Loading…</p>
  </main>
);

const routeLoadingFallback = (
  <div className="min-h-screen bg-bg text-fg flex items-center justify-center font-sans">
    <p className="text-muted">Loading…</p>
  </div>
);

type ReauthBannerProps = {
  email: string | null;
  isSigningIn: boolean;
  error: string | null;
  onSignIn: () => void;
  onCancel: () => void;
  onSignOut: () => void;
};

function ReauthBanner({
  email,
  isSigningIn,
  error,
  onSignIn,
  onCancel,
  onSignOut,
}: ReauthBannerProps): JSX.Element {
  return (
    <div
      role="alert"
      className="border-b border-accent/40 bg-accent/10 text-fg"
    >
      <div className="max-w-6xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm">
        <div className="space-y-0.5 min-w-0">
          <p className="font-medium text-accent">Session expired — sign in to save your work</p>
          <p className="text-fg/80 break-words">
            {error ?? 'Your session expired. Sign in with Google to continue without losing your edits.'}
            {email ? ` (${email})` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onSignIn}
            disabled={isSigningIn}
            className="inline-flex items-center justify-center rounded-md bg-primary text-primary-fg px-3 py-1.5 font-medium hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
          >
            {isSigningIn ? 'Opening Google sign-in…' : 'Sign in with Google'}
          </button>
          {isSigningIn ? (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center justify-center rounded-md border border-border bg-surface-2 px-3 py-1.5 font-medium hover:bg-border transition-colors"
            >
              Cancel
            </button>
          ) : null}
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center justify-center rounded-md border border-border bg-surface-2 px-3 py-1.5 font-medium hover:bg-border transition-colors"
          >
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}

export function App(): JSX.Element {
  const { status, email, error, accountGeneration, signIn, cancelSignIn, signOut } = useAuth();

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (!hasPendingEntryWrites()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  if (status === 'bootstrapping') {
    return fullScreenLoadingFallback;
  }

  const isInPlaceReauth =
    status === 'reauth-required' || (status === 'signing-in' && email !== null);

  if (status !== 'signed-in' && !isInPlaceReauth) {
    return (
      <>
        <RouteErrorBoundary>
          <Suspense fallback={fullScreenLoadingFallback}>
            <LoginPage />
          </Suspense>
        </RouteErrorBoundary>
        <Toaster position="top-right" richColors closeButton />
      </>
    );
  }

  return (
    <>
      <AppShell key={accountGeneration}>
        {isInPlaceReauth ? (
          <ReauthBanner
            email={email}
            isSigningIn={status === 'signing-in'}
            error={error}
            onSignIn={signIn}
            onCancel={cancelSignIn}
            onSignOut={signOut}
          />
        ) : null}
        <RouteErrorBoundary>
          <Suspense fallback={routeLoadingFallback}>
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/entry" element={<EntryPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </RouteErrorBoundary>
      </AppShell>
      <Toaster position="top-right" richColors closeButton />
    </>
  );
}
