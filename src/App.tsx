import { lazy, Suspense, type JSX } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import { useAuth } from './contexts/AuthContext';
import { AppShell } from './components/layout/AppShell';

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

export function App(): JSX.Element {
  const { status } = useAuth();

  if (status === 'bootstrapping') {
    return fullScreenLoadingFallback;
  }

  if (status !== 'signed-in') {
    return (
      <>
        <Suspense fallback={fullScreenLoadingFallback}>
          <LoginPage />
        </Suspense>
        <Toaster position="top-right" richColors closeButton />
      </>
    );
  }

  return (
    <>
      <AppShell>
        <Suspense fallback={routeLoadingFallback}>
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/entry" element={<EntryPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </AppShell>
      <Toaster position="top-right" richColors closeButton />
    </>
  );
}
