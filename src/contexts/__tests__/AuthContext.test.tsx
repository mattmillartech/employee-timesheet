import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee, Slot } from '@/types';
import {
  getEntryDraftSession,
  hasPendingEntryWrites,
  isEntryDraftSessionActive,
  resetEntryDraftStore,
} from '@/lib/entryDraftStore';

const mockFetchUserInfo = vi.fn();
const mockEnsureSettingsTab = vi.fn();
const mockGetEmployees = vi.fn();
const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockListAppTimesheets = vi.fn();
const { mockAllowedEmails } = vi.hoisted(() => ({
  mockAllowedEmails: [] as string[],
}));

vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return {
    ...actual,
    ENV: {
      googleClientId: 'test-client-id',
      allowedGoogleEmails: mockAllowedEmails,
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
import { isAccountSwitchedError, useSheetRunner } from '@/hooks/useSheetData';
import {
  LOCALSTORAGE_AUTH_SESSION_KEY,
  SILENT_TOKEN_REFRESH_TIMEOUT_MS,
  TOKEN_EXPIRY_BUFFER_MS,
  TOKEN_PROACTIVE_REFRESH_MS,
} from '@/lib/constants';
import { SheetsApiError } from '@/lib/sheetsApi';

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

type GisMockControls = {
  requestAccessToken: ReturnType<
    typeof vi.fn<
      (overrideConfig?: { prompt?: '' | 'consent' | 'select_account'; hint?: string }) => void
    >
  >;
  revoke: ReturnType<typeof vi.fn<(accessToken: string, done?: () => void) => void>>;
  resolveToken: (token: string, expiresIn?: number) => void;
  rejectToken: (error: string) => void;
  rejectWithErrorCallback: (message: string) => void;
};

function installGisMock(): GisMockControls {
  let activeCallback: ((response: GisTokenResponse) => void) | null = null;
  let activeErrorCallback: ((err: GisTokenError) => void) | null = null;

  const requestAccessToken = vi.fn<
    (overrideConfig?: { prompt?: '' | 'consent' | 'select_account'; hint?: string }) => void
  >();
  const revoke = vi.fn<(accessToken: string, done?: () => void) => void>();

  window.google = {
    accounts: {
      oauth2: {
        initTokenClient: vi.fn((config) => {
          activeCallback = config.callback;
          activeErrorCallback = config.error_callback ?? null;
          return { requestAccessToken };
        }),
        revoke,
        hasGrantedAllScopes: vi.fn(() => true),
      },
    },
  };

  return {
    requestAccessToken,
    revoke,
    resolveToken: (access_token: string, expires_in = 3600) => {
      if (!activeCallback) throw new Error('GIS token client not initialized');
      activeCallback({
        access_token,
        token_type: 'Bearer',
        expires_in,
        scope: 'spreadsheets',
      });
    },
    rejectToken: (error: string) => {
      if (!activeCallback) throw new Error('GIS token client not initialized');
      activeCallback({
        access_token: '',
        token_type: 'Bearer',
        expires_in: 0,
        scope: '',
        error,
      });
    },
    rejectWithErrorCallback: (message: string) => {
      if (!activeErrorCallback) throw new Error('GIS error_callback not initialized');
      activeErrorCallback({ type: 'popup_failed_to_open', message });
    },
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

function seedRawStoredSession(session: { email: string; token: string; expiresAt: number }): void {
  localStorage.setItem(LOCALSTORAGE_AUTH_SESSION_KEY, JSON.stringify(session));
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

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readPersistedSession(): { email: string; token: string; expiresAt: number } | null {
  const raw = localStorage.getItem(LOCALSTORAGE_AUTH_SESSION_KEY);
  return raw ? (JSON.parse(raw) as { email: string; token: string; expiresAt: number }) : null;
}

describe('AuthContext helpers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    localStorage.clear();
    mockAllowedEmails.length = 0;
    mockFetchUserInfo.mockReset();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });

  afterEach(() => {
    cleanup();
    delete window.google;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('runs silent refresh on mount for an expired stored session and persists the new token', async () => {
    const gis = installGisMock();
    const expiredAt = Date.now() - 10_000;
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'stale-token',
      expiresAt: expiredAt,
    });

    const { result } = renderHook(() => useAuth(), { wrapper });

    // Optimistically signed in immediately while silent refresh is in flight.
    expect(result.current.status).toBe('signed-in');
    expect(result.current.email).toBe('alice@example.com');
    expect(result.current.expiresAt).toBe(expiredAt);

    await act(async () => {
      await Promise.resolve();
    });

    expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);
    expect(gis.requestAccessToken).toHaveBeenCalledWith({
      prompt: '',
      hint: 'alice@example.com',
    });

    const expectedExpiresAt = Date.now() + 3600 * 1000;
    await act(async () => {
      gis.resolveToken('fresh-mount-token', 3600);
      await Promise.resolve();
    });

    expect(result.current.status).toBe('signed-in');
    expect(result.current.expiresAt).toBe(expectedExpiresAt);
    expect(readPersistedSession()).toEqual({
      email: 'alice@example.com',
      token: 'fresh-mount-token',
      expiresAt: expectedExpiresAt,
    });
  });

  it('swallows mount silent refresh errors without clobbering optimistic signed-in state', async () => {
    const gis = installGisMock();
    const expiredAt = Date.now() - 10_000;
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'stale-token',
      expiresAt: expiredAt,
    });

    const { result } = renderHook(() => useAuth(), { wrapper });

    await act(async () => {
      await Promise.resolve();
    });

    expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);

    await act(async () => {
      gis.rejectToken('interaction_required');
      await Promise.resolve();
    });

    expect(result.current.status).toBe('signed-in');
    expect(result.current.email).toBe('alice@example.com');
    expect(result.current.expiresAt).toBe(expiredAt);
    expect(result.current.error).toBeNull();
    expect(readPersistedSession()?.token).toBe('stale-token');
  });

  it('skips post-await state updates when unmounted during mount silent refresh', async () => {
    const gis = installGisMock();
    const expiredAt = Date.now() - 10_000;
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'stale-token',
      expiresAt: expiredAt,
    });

    const { unmount } = renderHook(() => useAuth(), { wrapper });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);

    // Unmount sets `cancelled = true` before the silent refresh resolves.
    unmount();

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    await act(async () => {
      gis.resolveToken('late-mount-token', 3600);
      await Promise.resolve();
      await Promise.resolve();
    });

    // initTokenClient's callback persists once on token arrival, while
    // runSilentRefresh skips its post-await persistCurrent() + setState().
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    setItemSpy.mockRestore();
  });

  it('skips post-await persistence and state updates when proactive refresh is cancelled in flight', async () => {
    const gis = installGisMock();
    const initialExpiresAt = Date.now() + TOKEN_PROACTIVE_REFRESH_MS + 5_000;
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'initial-token',
      expiresAt: initialExpiresAt,
    });

    const { result } = renderHook(() => useAuth(), { wrapper });
    expect(result.current.status).toBe('signed-in');
    expect(gis.requestAccessToken).not.toHaveBeenCalled();

    // Advance into the proactive refresh window.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });

    expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);
    expect(gis.requestAccessToken).toHaveBeenCalledWith({
      prompt: '',
      hint: 'alice@example.com',
    });

    // Sign out while the proactive silent refresh is still in flight; this
    // cancels the proactive effect and clears the session.
    act(() => {
      result.current.signOut();
    });
    expect(result.current.status).toBe('signed-out');
    expect(result.current.expiresAt).toBeNull();
    expect(readPersistedSession()).toBeNull();

    // Resolving the stale in-flight refresh must not re-populate state or storage.
    await act(async () => {
      gis.resolveToken('late-stale-token', 3600);
      await Promise.resolve();
    });

    expect(result.current.status).toBe('signed-out');
    expect(result.current.expiresAt).toBeNull();
    expect(readPersistedSession()).toBeNull();
  });

  it('proactively refreshes and updates expiresAt while visible, and swallows errors', async () => {
    const gis = installGisMock();
    const initialExpiresAt = Date.now() + TOKEN_PROACTIVE_REFRESH_MS + 2_000;
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'initial-token',
      expiresAt: initialExpiresAt,
    });

    const { result } = renderHook(() => useAuth(), { wrapper });

    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);

    // First proactive refresh fails — error is swallowed and session stays signed-in.
    await act(async () => {
      gis.rejectToken('access_denied');
      await Promise.resolve();
    });
    expect(result.current.status).toBe('signed-in');
    expect(result.current.expiresAt).toBe(initialExpiresAt);

    // Tab hides then returns while inside the proactive window -> refreshes immediately.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledTimes(2);

    const renewedExpiresAt = Date.now() + 3600 * 1000;
    await act(async () => {
      gis.resolveToken('proactive-token', 3600);
      await Promise.resolve();
    });

    expect(result.current.status).toBe('signed-in');
    expect(result.current.expiresAt).toBe(renewedExpiresAt);
    expect(readPersistedSession()?.token).toBe('proactive-token');
  });

  it('revokes token before clearing session when completeSignIn rejects a non-allowlisted email', async () => {
    const gis = installGisMock();
    mockAllowedEmails.push('allowed@example.com');
    mockFetchUserInfo.mockResolvedValueOnce({ email: 'intruder@example.com' });

    const callOrder: string[] = [];
    gis.revoke.mockImplementation((token) => {
      callOrder.push(`revoke:${token}`);
    });
    const removeItemSpy = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation((key: string) => {
        callOrder.push(`removeItem:${key}`);
      });

    const { result } = renderHook(() => useAuth(), { wrapper });

    act(() => {
      result.current.signIn();
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledWith({ prompt: 'consent' });

    await act(async () => {
      gis.resolveToken('unauthorized-token', 3600);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.status).toBe('unauthorized');
    expect(result.current.email).toBe('intruder@example.com');
    expect(result.current.expiresAt).toBeNull();
    expect(callOrder).toEqual([
      'revoke:unauthorized-token',
      `removeItem:${LOCALSTORAGE_AUTH_SESSION_KEY}`,
    ]);
    removeItemSpy.mockRestore();

    // Token ref was cleared, so getToken must request a new token rather than returning the revoked one.
    let tokenPromise!: Promise<string>;
    await act(async () => {
      tokenPromise = result.current.getToken();
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledTimes(2);
    await act(async () => {
      gis.rejectToken('cancelled');
      await tokenPromise.catch(() => undefined);
    });
  });

  it('revokes token before clearing session in signOut', async () => {
    const gis = installGisMock();
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'active-token',
      expiresAt: Date.now() + TOKEN_EXPIRY_BUFFER_MS + 60_000,
    });

    const callOrder: string[] = [];
    gis.revoke.mockImplementation((token) => {
      callOrder.push(`revoke:${token}`);
    });
    const origRemoveItem = Storage.prototype.removeItem;
    const removeItemSpy = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(function (this: Storage, key: string) {
        callOrder.push(`removeItem:${key}`);
        origRemoveItem.call(this, key);
      });

    const { result } = renderHook(() => useAuth(), { wrapper });
    expect(result.current.status).toBe('signed-in');

    act(() => {
      result.current.signOut();
    });

    expect(result.current.status).toBe('signed-out');
    expect(result.current.email).toBeNull();
    expect(result.current.expiresAt).toBeNull();
    expect(readPersistedSession()).toBeNull();
    expect(callOrder).toEqual([
      'revoke:active-token',
      `removeItem:${LOCALSTORAGE_AUTH_SESSION_KEY}`,
    ]);
    removeItemSpy.mockRestore();

    // Token ref was cleared, so getToken must trigger a fresh request instead of returning 'active-token'.
    let tokenPromise!: Promise<string>;
    await act(async () => {
      tokenPromise = result.current.getToken();
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);
    await act(async () => {
      gis.rejectToken('signed_out');
      await tokenPromise.catch(() => undefined);
    });
  });

  it('clears stored token, transitions to reauth-required, and rethrows when getToken refresh fails', async () => {
    const gis = installGisMock();
    seedRawStoredSession({
      email: 'alice@example.com',
      token: 'valid-token',
      expiresAt: Date.now() + TOKEN_EXPIRY_BUFFER_MS + 60_000,
    });

    const { result } = renderHook(() => useAuth(), { wrapper });
    expect(result.current.status).toBe('signed-in');

    let caughtError: unknown;
    await act(async () => {
      const tokenPromise = result.current.getToken({ forceRefresh: true }).catch((err: unknown) => {
        caughtError = err;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(gis.requestAccessToken).toHaveBeenCalledTimes(1);
      gis.rejectWithErrorCallback('Failed to open popup window');
      await tokenPromise;
    });

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe('Failed to open popup window');
    expect(result.current.status).toBe('reauth-required');
    expect(result.current.email).toBe('alice@example.com');
    expect(result.current.expiresAt).toBeNull();
    expect(result.current.error).toBe('Your session expired. Sign in with Google to continue.');
    expect(readPersistedSession()).toBeNull();

    // Verify tokenRef was cleared (subsequent getToken triggers another refresh attempt).
    let retryPromise!: Promise<string>;
    await act(async () => {
      retryPromise = result.current.getToken();
      await Promise.resolve();
    });
    expect(gis.requestAccessToken).toHaveBeenCalledTimes(2);
    await act(async () => {
      gis.rejectToken('still_signed_out');
      await retryPromise.catch(() => undefined);
    });
  });
});

const ALICE_EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
];

const BOB_EMPLOYEES: Employee[] = [
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 1 },
];

describe('AuthContext token timeouts, prompt isolation, and in-place reauth', () => {
  beforeEach(() => {
    localStorage.clear();
    resetEntryDraftStore();
    mockAllowedEmails.length = 0;
    mockFetchUserInfo.mockReset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    delete window.google;
    localStorage.clear();
    resetEntryDraftStore();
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

  describe('monotonic sign-in attempt identity with deferred fetchUserInfo', () => {
    it('ignores late fetchUserInfo resolution after cancelSignIn from signed-out and from reauth-required', async () => {
      const { clients, requestAccessTokenCalls, revokeMock } = setupMockGis();

      let authRef!: ReturnType<typeof useAuth>;
      function Harness(): JSX.Element {
        authRef = useAuth();
        return <div data-testid="status">{authRef.status}</div>;
      }

      render(
        <AuthProvider>
          <Harness />
        </AuthProvider>,
      );

      expect(authRef.status).toBe('signed-out');
      const initialGen = authRef.accountGeneration;

      // 1. Cancel after GIS resolves from signed-out.
      const userInfoA = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(userInfoA.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(1);
      });

      act(() => {
        clients[0]?.callback({
          access_token: 'cancelled-token-1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('cancelled-token-1');
      });

      act(() => {
        authRef.cancelSignIn();
      });
      expect(authRef.status).toBe('signed-out');
      expect(authRef.email).toBeNull();
      expect(authRef.accountGeneration).toBe(initialGen);
      expect(readPersistedSession()).toBeNull();

      // Late resolution of cancelled attempt must not publish token/email/state/storage or bump generation.
      await act(async () => {
        userInfoA.resolve({ email: 'alice@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('signed-out');
      expect(authRef.email).toBeNull();
      expect(authRef.accountGeneration).toBe(initialGen);
      expect(readPersistedSession()).toBeNull();
      expect(revokeMock).not.toHaveBeenCalled();

      // 2. Now sign in as Alice, expire to reauth-required, then cancel after GIS resolves.
      mockFetchUserInfo.mockResolvedValueOnce({ email: 'alice@example.com' });
      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(2);
      });
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'alice-token-1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(authRef.status).toBe('signed-in');
      });
      const aliceGen = authRef.accountGeneration;

      // Expire Alice into reauth-required.
      let expirePromise!: Promise<string>;
      act(() => {
        expirePromise = authRef.getToken({ forceRefresh: true });
      });
      void expirePromise.catch(() => undefined);
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(3);
      });
      act(() => {
        clients[clients.length - 1]?.error_callback?.({
          type: 'popup_failed_to_open',
          message: 'expired',
        });
      });
      await waitFor(() => {
        expect(authRef.status).toBe('reauth-required');
      });

      const userInfoB = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(userInfoB.promise);
      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(4);
      });
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'cancelled-reauth-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('cancelled-reauth-token');
      });

      act(() => {
        authRef.cancelSignIn();
      });
      expect(authRef.status).toBe('reauth-required');
      expect(authRef.email).toBe('alice@example.com');
      expect(authRef.accountGeneration).toBe(aliceGen);

      await act(async () => {
        userInfoB.resolve({ email: 'bob@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('reauth-required');
      expect(authRef.email).toBe('alice@example.com');
      expect(authRef.accountGeneration).toBe(aliceGen);
      expect(readPersistedSession()).toBeNull();
      expect(revokeMock).not.toHaveBeenCalled();
    });

    it('ignores late fetchUserInfo resolution after signOut', async () => {
      const { clients, requestAccessTokenCalls, revokeMock } = setupMockGis();
      seedStoredSession('alice@example.com');

      let authRef!: ReturnType<typeof useAuth>;
      function Harness(): JSX.Element {
        authRef = useAuth();
        return <div data-testid="status">{authRef.status}</div>;
      }

      render(
        <AuthProvider>
          <Harness />
        </AuthProvider>,
      );

      expect(authRef.status).toBe('signed-in');
      const genBeforeSignOut = authRef.accountGeneration;

      const deferredInfo = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(deferredInfo.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(1);
      });
      act(() => {
        clients[0]?.callback({
          access_token: 'pre-signout-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('pre-signout-token');
      });

      act(() => {
        authRef.signOut();
      });
      const genAfterSignOut = authRef.accountGeneration;
      expect(genAfterSignOut).toBeGreaterThan(genBeforeSignOut);
      expect(authRef.status).toBe('signed-out');
      expect(authRef.email).toBeNull();
      expect(readPersistedSession()).toBeNull();

      // Late userinfo resolution must not resurrect the session or change generation.
      await act(async () => {
        deferredInfo.resolve({ email: 'alice@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('signed-out');
      expect(authRef.email).toBeNull();
      expect(authRef.accountGeneration).toBe(genAfterSignOut);
      expect(readPersistedSession()).toBeNull();
      // Only the initial token (if any) was revoked by signOut; stale attempt did not trigger another revoke.
      expect(revokeMock).toHaveBeenCalledTimes(1);
      expect(revokeMock).toHaveBeenCalledWith('initial-token', expect.any(Function));
    });

    it('ignores late attempt A fetchUserInfo after attempt B is accepted and keeps pending writes fenced', async () => {
      const { clients, requestAccessTokenCalls } = setupMockGis();
      seedStoredSession('alice@example.com');

      let authRef!: ReturnType<typeof useAuth>;
      let runnerRef!: ReturnType<typeof useSheetRunner>;
      function Harness(): JSX.Element {
        authRef = useAuth();
        runnerRef = useSheetRunner();
        return <div data-testid="status">{authRef.status}</div>;
      }

      render(
        <AuthProvider>
          <Harness />
        </AuthProvider>,
      );

      expect(authRef.status).toBe('signed-in');
      const aliceGen = authRef.accountGeneration;

      // Start a pending write under Alice's generation that blocks before 401.
      const pendingWriteGate = deferred<string>();
      const writeTokens: string[] = [];
      let pendingWritePromise!: Promise<string>;
      act(() => {
        pendingWritePromise = runnerRef((token) => {
          writeTokens.push(token);
          return pendingWriteGate.promise;
        });
      });
      await waitFor(() => {
        expect(writeTokens).toEqual(['initial-token']);
      });

      // Attempt A: GIS settles, fetchUserInfo A stays pending.
      const userInfoA = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(userInfoA.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(1);
      });
      act(() => {
        clients[0]?.callback({
          access_token: 'alice-late-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('alice-late-token');
      });

      // Attempt B: supersedes A, completes as Bob.
      mockFetchUserInfo.mockResolvedValueOnce({ email: 'bob@example.com' });
      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(2);
      });
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'bob-accepted-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });

      await waitFor(() => {
        expect(authRef.status).toBe('signed-in');
        expect(authRef.email).toBe('bob@example.com');
      });
      const bobGen = authRef.accountGeneration;
      expect(bobGen).toBeGreaterThan(aliceGen);
      expect(readPersistedSession()?.email).toBe('bob@example.com');
      expect(readPersistedSession()?.token).toBe('bob-accepted-token');
      await expect(authRef.getToken()).resolves.toBe('bob-accepted-token');

      // Now Attempt A's deferred fetchUserInfo resolves late as Alice.
      await act(async () => {
        userInfoA.resolve({ email: 'alice@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      // State, token, storage, and generation must remain Bob's and never move backward.
      expect(authRef.status).toBe('signed-in');
      expect(authRef.email).toBe('bob@example.com');
      expect(authRef.accountGeneration).toBe(bobGen);
      expect(authRef.getAccountGeneration()).toBe(bobGen);
      expect(readPersistedSession()?.email).toBe('bob@example.com');
      expect(readPersistedSession()?.token).toBe('bob-accepted-token');
      await expect(authRef.getToken()).resolves.toBe('bob-accepted-token');

      // Alice's pending write rejects with 401 and must NOT retry with Bob's token.
      let writeError: unknown;
      const writeSettled = pendingWritePromise.catch((err) => {
        writeError = err;
      });
      await act(async () => {
        pendingWriteGate.reject(new SheetsApiError(401, 'Unauthorized'));
        await writeSettled;
      });
      expect(isAccountSwitchedError(writeError)).toBe(true);
      expect(writeTokens).toEqual(['initial-token']);
    });

    it('ignores late attempt A fetchUserInfo while attempt B is still signing-in', async () => {
      const { clients, requestAccessTokenCalls } = setupMockGis();

      let authRef!: ReturnType<typeof useAuth>;
      function Harness(): JSX.Element {
        authRef = useAuth();
        return <div data-testid="status">{authRef.status}</div>;
      }

      render(
        <AuthProvider>
          <Harness />
        </AuthProvider>,
      );

      const initialGen = authRef.accountGeneration;
      const userInfoA = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(userInfoA.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(1);
      });
      act(() => {
        clients[0]?.callback({
          access_token: 'attempt-a-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('attempt-a-token');
      });

      // Start attempt B before attempt A's fetchUserInfo settles.
      const userInfoB = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(userInfoB.promise);
      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(2);
      });
      expect(authRef.status).toBe('signing-in');

      // Attempt A resolves late while Attempt B is still awaiting GIS.
      await act(async () => {
        userInfoA.resolve({ email: 'alice@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('signing-in');
      expect(authRef.email).toBeNull();
      expect(authRef.accountGeneration).toBe(initialGen);
      expect(readPersistedSession()).toBeNull();

      // Now complete Attempt B cleanly.
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'attempt-b-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('attempt-b-token');
      });
      await act(async () => {
        userInfoB.resolve({ email: 'bob@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('signed-in');
      expect(authRef.email).toBe('bob@example.com');
      expect(authRef.accountGeneration).toBe(initialGen + 1);
      expect(readPersistedSession()?.token).toBe('attempt-b-token');
      await expect(authRef.getToken()).resolves.toBe('attempt-b-token');
    });

    it('ignores older unauthorized denial and fetchUserInfo rejection after attempt B is accepted or started', async () => {
      mockAllowedEmails.push('alice@example.com', 'bob@example.com');
      const { clients, requestAccessTokenCalls, revokeMock } = setupMockGis();

      let authRef!: ReturnType<typeof useAuth>;
      function Harness(): JSX.Element {
        authRef = useAuth();
        return <div data-testid="status">{authRef.status}</div>;
      }

      render(
        <AuthProvider>
          <Harness />
        </AuthProvider>,
      );

      // 1. Older unauthorized denial arriving AFTER attempt B is accepted.
      const deniedInfoA = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(deniedInfoA.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(1);
      });
      act(() => {
        clients[0]?.callback({
          access_token: 'denied-token-a',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('denied-token-a');
      });

      // Attempt B signs in as allowed Bob.
      mockFetchUserInfo.mockResolvedValueOnce({ email: 'bob@example.com' });
      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(2);
      });
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'bob-token-1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(authRef.status).toBe('signed-in');
        expect(authRef.email).toBe('bob@example.com');
      });
      const bobGen = authRef.accountGeneration;

      // Now older attempt A resolves as an unauthorized email.
      await act(async () => {
        deniedInfoA.resolve({ email: 'unauthorized@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Bob's accepted session must NOT be blanked, revoked, or have generation bumped.
      expect(authRef.status).toBe('signed-in');
      expect(authRef.email).toBe('bob@example.com');
      expect(authRef.accountGeneration).toBe(bobGen);
      expect(readPersistedSession()?.token).toBe('bob-token-1');
      await expect(authRef.getToken()).resolves.toBe('bob-token-1');
      expect(revokeMock).not.toHaveBeenCalled();

      // 2. Older fetchUserInfo rejection arriving while a newer attempt C is still signing-in.
      const failingInfo = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(failingInfo.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(3);
      });
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'failing-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('failing-token');
      });

      // Start newer attempt C while failingInfo is still pending.
      mockFetchUserInfo.mockResolvedValueOnce({ email: 'alice@example.com' });
      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(4);
      });
      expect(authRef.status).toBe('signing-in');

      // Reject older failingInfo — must NOT abort newer attempt C's signing-in state.
      await act(async () => {
        failingInfo.reject(new Error('stale userinfo error'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('signing-in');
      expect(authRef.error).toBeNull();

      // Complete attempt C cleanly as Alice.
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'alice-token-c',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(authRef.status).toBe('signed-in');
        expect(authRef.email).toBe('alice@example.com');
      });
      expect(authRef.accountGeneration).toBe(bobGen + 1);
      expect(readPersistedSession()?.token).toBe('alice-token-c');
      await expect(authRef.getToken()).resolves.toBe('alice-token-c');
    });

    it('preserves same-account deferred fetchUserInfo success without bumping accountGeneration', async () => {
      const { clients, requestAccessTokenCalls } = setupMockGis();
      seedStoredSession('alice@example.com');

      let authRef!: ReturnType<typeof useAuth>;
      function Harness(): JSX.Element {
        authRef = useAuth();
        return <div data-testid="status">{authRef.status}</div>;
      }

      render(
        <AuthProvider>
          <Harness />
        </AuthProvider>,
      );

      expect(authRef.status).toBe('signed-in');
      const aliceGen = authRef.accountGeneration;

      // Expire Alice into reauth-required.
      let failPromise!: Promise<string>;
      act(() => {
        failPromise = authRef.getToken({ forceRefresh: true });
      });
      void failPromise.catch(() => undefined);
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(1);
      });
      act(() => {
        clients[0]?.error_callback?.({
          type: 'popup_failed_to_open',
          message: 'expired',
        });
      });
      await waitFor(() => {
        expect(authRef.status).toBe('reauth-required');
      });
      expect(readPersistedSession()).toBeNull();

      // Sign in with deferred fetchUserInfo returning the same account.
      const deferredInfo = deferred<{ email: string }>();
      mockFetchUserInfo.mockReturnValueOnce(deferredInfo.promise);

      act(() => {
        authRef.signIn();
      });
      await waitFor(() => {
        expect(requestAccessTokenCalls).toHaveLength(2);
      });
      act(() => {
        clients[clients.length - 1]?.callback({
          access_token: 'alice-renewed-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      });
      await waitFor(() => {
        expect(mockFetchUserInfo).toHaveBeenCalledWith('alice-renewed-token');
      });

      // Before fetchUserInfo resolves, token is not published or persisted yet.
      expect(authRef.status).toBe('signing-in');
      expect(readPersistedSession()).toBeNull();

      await act(async () => {
        deferredInfo.resolve({ email: 'alice@example.com' });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(authRef.status).toBe('signed-in');
      expect(authRef.email).toBe('alice@example.com');
      expect(authRef.accountGeneration).toBe(aliceGen);
      expect(readPersistedSession()?.email).toBe('alice@example.com');
      expect(readPersistedSession()?.token).toBe('alice-renewed-token');
      await expect(authRef.getToken()).resolves.toBe('alice-renewed-token');
    });
  });
});

function AuthConsumer(): JSX.Element {
  const { status, email, signOut } = useAuth();
  return (
    <div>
      <span data-testid="auth-status">{status}</span>
      <span data-testid="auth-email">{email ?? ''}</span>
      <button type="button" onClick={signOut}>
        Sign out
      </button>
    </div>
  );
}

describe('AuthContext entryDraftStore cleanup', () => {
  beforeEach(() => {
    localStorage.clear();
    resetEntryDraftStore();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    resetEntryDraftStore();
  });

  it('rotates session generation, quarantines unresolved queue work, and clears active store on signOut', async () => {
    localStorage.setItem(
      LOCALSTORAGE_AUTH_SESSION_KEY,
      JSON.stringify({
        email: 'alice@example.com',
        token: 'synthetic-token',
        expiresAt: Date.now() + 3_600_000,
      }),
    );

    render(
      <AuthProvider>
        <AuthConsumer />
      </AuthProvider>,
    );

    expect(screen.getByTestId('auth-status').textContent).toBe('signed-in');
    expect(screen.getByTestId('auth-email').textContent).toBe('alice@example.com');

    const oldSession = getEntryDraftSession();
    expect(oldSession.userEmail).toBe('alice@example.com');

    const syntheticSlot: Slot = {
      slotId: '2026-01-05|work|09:00|2',
      date: '2026-01-05',
      day: 'Mon',
      slotType: 'work',
      start: '09:00',
      end: '17:00',
      hours: 8,
      notes: 'Synthetic shift',
      rowIndex: 2,
    };
    const listKey = 'sheet-synthetic-1::alice';
    const key = `${listKey}::${syntheticSlot.slotId}`;

    let releaseInFlight!: () => void;
    const inFlight = new Promise<void>((res) => {
      releaseInFlight = res;
    });
    const oldTask = oldSession.queue.enqueue(listKey, () => inFlight);

    oldSession.lists.set(listKey, [syntheticSlot]);
    oldSession.queued.add(key);
    oldSession.base.set(key, syntheticSlot);
    oldSession.tried.set(key, syntheticSlot);
    oldSession.sent.set(key, syntheticSlot);
    oldSession.failed.set(key, { op: 'save', message: 'Network error' });
    oldSession.deleted.add(`${listKey}::deleted-slot`);

    expect(hasPendingEntryWrites()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(screen.getByTestId('auth-status').textContent).toBe('signed-out');
    expect(screen.getByTestId('auth-email').textContent).toBe('');

    const nextSession = getEntryDraftSession();
    expect(nextSession).not.toBe(oldSession);
    expect(nextSession.generation).toBeGreaterThan(oldSession.generation);
    expect(nextSession.userEmail).toBeNull();
    expect(isEntryDraftSessionActive(oldSession)).toBe(false);
    expect(isEntryDraftSessionActive(nextSession)).toBe(true);
    expect(nextSession.lists.size).toBe(0);
    expect(nextSession.queued.size).toBe(0);
    expect(nextSession.base.size).toBe(0);
    expect(nextSession.tried.size).toBe(0);
    expect(nextSession.sent.size).toBe(0);
    expect(nextSession.failed.size).toBe(0);
    expect(nextSession.deleted.size).toBe(0);
    expect(nextSession.queue.size()).toBe(0);
    expect(hasPendingEntryWrites()).toBe(false);

    releaseInFlight();
    await oldTask;
    expect(hasPendingEntryWrites()).toBe(false);
  });
});
