import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { AuthProvider } from '@/contexts/AuthContext';
import { LoginPage } from '../LoginPage';

describe('LoginPage sign-in cancellation and recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    delete window.google;
    localStorage.clear();
  });

  it('allows cancelling a stuck signing-in state and re-enables Sign in with Google', async () => {
    const requestAccessToken = vi.fn();
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient: vi.fn(() => ({ requestAccessToken })),
          revoke: vi.fn(),
          hasGrantedAllScopes: vi.fn(() => true),
        },
      },
    };

    render(
      <AuthProvider>
        <LoginPage />
      </AuthProvider>,
    );

    const signInButton = screen.getByRole('button', { name: 'Sign in with Google' });
    expect((signInButton as HTMLButtonElement).disabled).toBe(false);

    // Click Sign in with Google; GIS never invokes callback or error_callback.
    fireEvent.click(signInButton);

    await waitFor(() => {
      expect(requestAccessToken).toHaveBeenCalledTimes(1);
    });
    expect(requestAccessToken).toHaveBeenLastCalledWith({ prompt: 'consent' });

    const openingButton = screen.getByRole('button', { name: 'Opening Google sign-in…' });
    expect((openingButton as HTMLButtonElement).disabled).toBe(true);

    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    fireEvent.click(cancelButton);

    // Leaves signing-in state, re-enables Sign in with Google, and shows recovery copy.
    const restoredButton = await screen.findByRole('button', { name: 'Sign in with Google' });
    expect((restoredButton as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getByText(/Sign-in was cancelled/i)).toBeTruthy();

    // Clicking Sign in with Google again starts a fresh consent request.
    fireEvent.click(restoredButton);
    await waitFor(() => {
      expect(requestAccessToken).toHaveBeenCalledTimes(2);
    });
    expect(requestAccessToken).toHaveBeenLastCalledWith({ prompt: 'consent' });
  });
});
