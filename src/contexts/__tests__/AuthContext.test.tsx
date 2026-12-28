import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCALSTORAGE_AUTH_SESSION_KEY,
  TOKEN_EXPIRY_BUFFER_MS,
  TOKEN_PROACTIVE_REFRESH_MS,
} from '@/lib/constants';

const mockAllowedEmails: string[] = [];
const mockFetchUserInfo = vi.fn<(token: string) => Promise<{ email: string }>>();

vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return {
    ...actual,
    ENV: {
      ...actual.ENV,
      googleClientId: 'test-client-id',
      get allowedGoogleEmails(): readonly string[] {
        return mockAllowedEmails;
      },
    },
  };
});

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    fetchUserInfo: (token: string) => mockFetchUserInfo(token),
  };
});

import { AuthProvider, useAuth } from '../AuthContext';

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

function seedStoredSession(session: { email: string; token: string; expiresAt: number }): void {
  localStorage.setItem(LOCALSTORAGE_AUTH_SESSION_KEY, JSON.stringify(session));
}

function readRawStoredSession(): { email: string; token: string; expiresAt: number } | null {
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
    seedStoredSession({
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
    expect(readRawStoredSession()).toEqual({
      email: 'alice@example.com',
      token: 'fresh-mount-token',
      expiresAt: expectedExpiresAt,
    });
  });

  it('swallows mount silent refresh errors without clobbering optimistic signed-in state', async () => {
    const gis = installGisMock();
    const expiredAt = Date.now() - 10_000;
    seedStoredSession({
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
    expect(readRawStoredSession()?.token).toBe('stale-token');
  });

  it('skips post-await state updates when unmounted during mount silent refresh', async () => {
    const gis = installGisMock();
    const expiredAt = Date.now() - 10_000;
    seedStoredSession({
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
    seedStoredSession({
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
    expect(readRawStoredSession()).toBeNull();

    // Resolving the stale in-flight refresh must not re-populate state or storage.
    await act(async () => {
      gis.resolveToken('late-stale-token', 3600);
      await Promise.resolve();
    });

    expect(result.current.status).toBe('signed-out');
    expect(result.current.expiresAt).toBeNull();
    expect(readRawStoredSession()).toBeNull();
  });

  it('proactively refreshes and updates expiresAt while visible, and swallows errors', async () => {
    const gis = installGisMock();
    const initialExpiresAt = Date.now() + TOKEN_PROACTIVE_REFRESH_MS + 2_000;
    seedStoredSession({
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
    expect(readRawStoredSession()?.token).toBe('proactive-token');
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
    seedStoredSession({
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
    expect(readRawStoredSession()).toBeNull();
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

  it('clears session, transitions to signed-out, and rethrows when getToken refresh fails', async () => {
    const gis = installGisMock();
    seedStoredSession({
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
    expect(result.current.status).toBe('signed-out');
    expect(result.current.email).toBeNull();
    expect(result.current.expiresAt).toBeNull();
    expect(result.current.error).toBe('Your session expired. Please sign in again.');
    expect(readRawStoredSession()).toBeNull();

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
