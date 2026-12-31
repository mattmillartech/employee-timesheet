import { useEffect, useRef, useState, type JSX } from 'react';
import { MemoryRouter } from 'react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee } from '@/types';

const mockFetchUserInfo = vi.fn();
const mockEnsureSettingsTab = vi.fn();
const mockGetEmployees = vi.fn();
const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockListAppTimesheets = vi.fn();

vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return {
    ...actual,
    ENV: {
      googleClientId: 'test-client-id',
      allowedGoogleEmails: [],
      sheetIdFromEnv: '',
    },
  };
});

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    fetchUserInfo: (...args: unknown[]) => mockFetchUserInfo(...args),
    ensureSettingsTab: (...args: unknown[]) => mockEnsureSettingsTab(...args),
    getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
  };
});

vi.mock('@/lib/driveApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/driveApi')>();
  return {
    ...actual,
    readAppPrefs: (...args: unknown[]) => mockReadAppPrefs(...args),
    writeAppPrefs: (...args: unknown[]) => mockWriteAppPrefs(...args),
    listAppTimesheets: (...args: unknown[]) => mockListAppTimesheets(...args),
  };
});

vi.mock('@/pages/EntryPage', () => ({
  EntryPage: function MockStatefulEntryPage(): JSX.Element {
    const [draft, setDraft] = useState('');
    return (
      <div>
        <label htmlFor="unsaved-note">Unsaved note</label>
        <input
          id="unsaved-note"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      </div>
    );
  },
}));

import { AuthProvider, useAuth } from '../AuthContext';
import { SheetProvider, useSheet } from '../SheetContext';
import { App } from '@/App';
import {
  LOCALSTORAGE_AUTH_SESSION_KEY,
  SILENT_TOKEN_REFRESH_TIMEOUT_MS,
} from '@/lib/constants';

type CapturedClient = {
  callback: (response: GisTokenResponse) => void;
  error_callback?: (err: GisTokenError) => void;
  requestAccessToken: ReturnType<typeof vi.fn>;
};

function setupMockGis(): {
  clients: CapturedClient[];
  requestAccessTokenCalls: Array<{
    clientIndex: number;
    config?: { prompt?: '' | 'consent' | 'select_account'; hint?: string };
  }>;
  revokeMock: ReturnType<typeof vi.fn>;
} {
  const clients: CapturedClient[] = [];
  const requestAccessTokenCalls: Array<{
    clientIndex: number;
    config?: { prompt?: '' | 'consent' | 'select_account'; hint?: string };
  }> = [];
  const revokeMock = vi.fn();

  window.google = {
    accounts: {
      oauth2: {
        initTokenClient: vi.fn((config) => {
          const clientIndex = clients.length;
          const requestAccessToken = vi.fn((overrideConfig) => {
            requestAccessTokenCalls.push({ clientIndex, config: overrideConfig });
          });
          clients.push({
            callback: config.callback,
            error_callback: config.error_callback,
            requestAccessToken,
          });
          return { requestAccessToken };
        }),
        revoke: revokeMock,
        hasGrantedAllScopes: vi.fn(() => true),
      },
    },
  };

  return { clients, requestAccessTokenCalls, revokeMock };
}

function seedStoredSession(email = 'alice@example.com', expiresInMs = 3_600_000): void {
  localStorage.setItem(
    LOCALSTORAGE_AUTH_SESSION_KEY,
    JSON.stringify({
      email,
      token: 'initial-token',
      expiresAt: Date.now() + expiresInMs,
    }),
  );
}

const ALICE_EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
];

const BOB_EMPLOYEES: Employee[] = [
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 1 },
];

describe('AuthContext token timeouts, prompt isolation, and in-place reauth', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    delete window.google;
    localStorage.clear();
  });

  it('times out a stalled silent refresh, ignores its late callback, and allows subsequent requests', async () => {
    vi.useFakeTimers();
    const { clients, requestAccessTokenCalls } = setupMockGis();
    seedStoredSession('alice@example.com');

    let authRef!: ReturnType<typeof useAuth>;
    function Harness(): JSX.Element {
      const auth = useAuth();
      authRef = auth;
      return <div data-testid="status">{auth.status}</div>;
    }

    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );

    expect(screen.getByTestId('status').textContent).toBe('signed-in');

    let firstPromise!: Promise<string>;
    act(() => {
      firstPromise = authRef.getToken({ forceRefresh: true });
    });
    // Attach rejection handler immediately to avoid unhandled rejection warning.
    const firstResult = firstPromise.then(
      () => ({ ok: true as const }),
      (err: Error) => ({ ok: false as const, message: err.message }),
    );

    // Flush initTokenClient microtask so requestAccessToken is called.
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestAccessTokenCalls).toHaveLength(1);
    expect(requestAccessTokenCalls[0]?.config?.prompt).toBe('');

    // Advance past the silent refresh timeout without invoking GIS callback.
    await act(async () => {
      vi.advanceTimersByTime(SILENT_TOKEN_REFRESH_TIMEOUT_MS + 1);
      await Promise.resolve();
    });

    const settled = await firstResult;
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.message).toMatch(/timed out/i);
    }
    expect(authRef.status).toBe('reauth-required');
    expect(authRef.email).toBe('alice@example.com');

    // Trigger a subsequent silent token request and verify requestAccessToken is called again.
    let secondPromise!: Promise<string>;
    act(() => {
      secondPromise = authRef.getToken({ forceRefresh: true });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestAccessTokenCalls).toHaveLength(2);
    expect(clients).toHaveLength(2);

    // Late callback from the timed-out first client must be ignored.
    act(() => {
      clients[0]?.callback({
        access_token: 'stale-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      });
    });

    // Resolve the second client cleanly.
    act(() => {
      clients[1]?.callback({
        access_token: 'fresh-token-2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      });
    });

    await expect(secondPromise).resolves.toBe('fresh-token-2');
  });

  it('supersedes a stalled silent refresh immediately when signIn() is called', async () => {
    const { clients, requestAccessTokenCalls } = setupMockGis();
    seedStoredSession('alice@example.com');
    mockFetchUserInfo.mockResolvedValue({ email: 'alice@example.com' });

    let authRef!: ReturnType<typeof useAuth>;
    function Harness(): JSX.Element {
      const auth = useAuth();
      authRef = auth;
      return <div data-testid="status">{auth.status}</div>;
    }

    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );

    // Start a stalled silent refresh.
    let silentPromise!: Promise<string>;
    act(() => {
      silentPromise = authRef.getToken({ forceRefresh: true });
    });
    const silentSettled = silentPromise.then(
      () => ({ ok: true as const }),
      (err: Error) => ({ ok: false as const, message: err.message }),
    );

    await waitFor(() => {
      expect(requestAccessTokenCalls).toHaveLength(1);
    });
    expect(requestAccessTokenCalls[0]?.config?.prompt).toBe('');

    // Immediately call signIn() without waiting for the silent refresh.
    act(() => {
      authRef.signIn();
    });

    await waitFor(() => {
      expect(requestAccessTokenCalls).toHaveLength(2);
    });
    expect(requestAccessTokenCalls[1]?.config?.prompt).toBe('consent');
    expect(authRef.status).toBe('signing-in');

    // Silent promise should have been rejected immediately.
    const silentOutcome = await silentSettled;
    expect(silentOutcome.ok).toBe(false);

    // A late error_callback from the superseded silent client must not fail signIn.
    act(() => {
      clients[0]?.error_callback?.({ type: 'popup_failed_to_open', message: 'blocked' });
    });
    expect(authRef.status).toBe('signing-in');

    // Completing the consent client finishes sign-in.
    act(() => {
      clients[1]?.callback({
        access_token: 'consent-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      });
    });

    await waitFor(() => {
      expect(authRef.status).toBe('signed-in');
    });
  });

  it('keeps AppShell, active route state, and SheetContext intact across reauth-required and resets on account switch', async () => {
    const { clients, requestAccessTokenCalls } = setupMockGis();
    seedStoredSession('alice@example.com');

    mockReadAppPrefs.mockImplementation(async (token: string) => {
      if (token === 'bob-token') {
        return { fileId: 'prefs-bob', prefs: { sheetId: 'sheet-bob' } };
      }
      return { fileId: 'prefs-alice', prefs: { sheetId: 'sheet-alice' } };
    });
    mockEnsureSettingsTab.mockResolvedValue({
      timezone: 'America/Toronto',
      displayMode: '24h',
    });
    mockGetEmployees.mockImplementation(async (sheetId: string) => {
      return sheetId === 'sheet-bob' ? BOB_EMPLOYEES : ALICE_EMPLOYEES;
    });

    let authRef!: ReturnType<typeof useAuth>;
    let sheetRef!: ReturnType<typeof useSheet>;
    function Inspector(): JSX.Element {
      authRef = useAuth();
      sheetRef = useSheet();
      const mountCount = useRef(0);
      useEffect(() => {
        mountCount.current += 1;
      }, []);
      return (
        <div>
          <span data-testid="auth-status">{authRef.status}</span>
          <span data-testid="sheet-status">{sheetRef.status}</span>
          <span data-testid="employees-list">
            {sheetRef.employees.map((e) => e.displayName).join(',')}
          </span>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={['/entry']}>
        <AuthProvider>
          <SheetProvider>
            <Inspector />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    // Wait for initial sheet load and lazy EntryPage mount.
    await waitFor(() => {
      expect(screen.getByTestId('sheet-status').textContent).toBe('ready');
    });
    expect(screen.getByTestId('employees-list').textContent).toBe('Alice');
    const noteInput = await screen.findByLabelText('Unsaved note');
    fireEvent.change(noteInput, { target: { value: '8h shift unsaved' } });
    expect((noteInput as HTMLInputElement).value).toBe('8h shift unsaved');

    const initialReadPrefsCalls = mockReadAppPrefs.mock.calls.length;
    const initialGetEmployeesCalls = mockGetEmployees.mock.calls.length;

    // Trigger a silent refresh failure via getToken({ forceRefresh: true }).
    let failedGetToken!: Promise<string>;
    act(() => {
      failedGetToken = authRef.getToken({ forceRefresh: true });
    });
    const failedOutcome = failedGetToken.then(
      () => 'ok',
      (e: Error) => e.message,
    );

    await waitFor(() => {
      expect(requestAccessTokenCalls).toHaveLength(1);
    });
    act(() => {
      clients[0]?.error_callback?.({
        type: 'popup_failed_to_open',
        message: 'Failed to open popup window',
      });
    });
    expect(await failedOutcome).toBe('Failed to open popup window');

    // Status transitions to reauth-required, banner appears, child state & SheetContext stay intact.
    await waitFor(() => {
      expect(screen.getByTestId('auth-status').textContent).toBe('reauth-required');
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect((screen.getByLabelText('Unsaved note') as HTMLInputElement).value).toBe(
      '8h shift unsaved',
    );
    expect(screen.getByTestId('employees-list').textContent).toBe('Alice');
    expect(screen.getByTestId('sheet-status').textContent).toBe('ready');

    // Click Sign in with Google on the banner, then Cancel to verify non-destructive cancellation.
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => {
      expect(screen.getByTestId('auth-status').textContent).toBe('signing-in');
    });
    expect((screen.getByLabelText('Unsaved note') as HTMLInputElement).value).toBe(
      '8h shift unsaved',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.getByTestId('auth-status').textContent).toBe('reauth-required');
    });
    expect((screen.getByLabelText('Unsaved note') as HTMLInputElement).value).toBe(
      '8h shift unsaved',
    );

    // Complete re-authentication with the SAME email: zero extra Drive/Sheets reads!
    mockFetchUserInfo.mockResolvedValueOnce({ email: 'alice@example.com' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => {
      expect(requestAccessTokenCalls).toHaveLength(3);
    });
    act(() => {
      clients[clients.length - 1]?.callback({
        access_token: 'alice-refreshed-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('auth-status').textContent).toBe('signed-in');
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByLabelText('Unsaved note') as HTMLInputElement).value).toBe(
      '8h shift unsaved',
    );
    expect(mockReadAppPrefs.mock.calls.length).toBe(initialReadPrefsCalls);
    expect(mockGetEmployees.mock.calls.length).toBe(initialGetEmployeesCalls);

    // Now expire again and switch to a DIFFERENT allowed account (bob@example.com).
    let secondFail!: Promise<string>;
    act(() => {
      secondFail = authRef.getToken({ forceRefresh: true });
    });
    void secondFail.catch(() => undefined);
    await waitFor(() => {
      expect(requestAccessTokenCalls).toHaveLength(4);
    });
    act(() => {
      clients[clients.length - 1]?.error_callback?.({
        type: 'popup_failed_to_open',
        message: 'expired again',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('auth-status').textContent).toBe('reauth-required');
    });

    mockFetchUserInfo.mockResolvedValueOnce({ email: 'bob@example.com' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => {
      expect(requestAccessTokenCalls).toHaveLength(5);
    });
    act(() => {
      clients[clients.length - 1]?.callback({
        access_token: 'bob-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('employees-list').textContent).toBe('Bob');
    });
    expect(sheetRef.sheetId).toBe('sheet-bob');
    expect((screen.getByLabelText('Unsaved note') as HTMLInputElement).value).toBe('');
  });
});
