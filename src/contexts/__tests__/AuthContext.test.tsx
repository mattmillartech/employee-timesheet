import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { LOCALSTORAGE_AUTH_SESSION_KEY } from '@/lib/constants';
import {
  entryDraftStore,
  hasPendingEntryWrites,
  resetEntryDraftStore,
} from '@/lib/entryDraftStore';
import type { Slot } from '@/types';

function AuthConsumer() {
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

  it('clears entryDraftStore and resets hasPendingEntryWrites() on signOut', () => {
    localStorage.setItem(
      LOCALSTORAGE_AUTH_SESSION_KEY,
      JSON.stringify({
        email: 'alice@example.com',
        token: 'synthetic-token',
        expiresAt: Date.now() + 3_600_000,
      }),
    );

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

    entryDraftStore.lists.set(listKey, [syntheticSlot]);
    entryDraftStore.queued.add(key);
    entryDraftStore.base.set(key, syntheticSlot);
    entryDraftStore.tried.set(key, syntheticSlot);
    entryDraftStore.sent.set(key, syntheticSlot);
    entryDraftStore.failed.set(key, { op: 'save', message: 'Network error' });
    entryDraftStore.deleted.add(`${listKey}::deleted-slot`);

    expect(hasPendingEntryWrites()).toBe(true);

    render(
      <AuthProvider>
        <AuthConsumer />
      </AuthProvider>,
    );

    expect(screen.getByTestId('auth-status').textContent).toBe('signed-in');
    expect(screen.getByTestId('auth-email').textContent).toBe('alice@example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(screen.getByTestId('auth-status').textContent).toBe('signed-out');
    expect(screen.getByTestId('auth-email').textContent).toBe('');
    expect(entryDraftStore.lists.size).toBe(0);
    expect(entryDraftStore.queued.size).toBe(0);
    expect(entryDraftStore.base.size).toBe(0);
    expect(entryDraftStore.tried.size).toBe(0);
    expect(entryDraftStore.sent.size).toBe(0);
    expect(entryDraftStore.failed.size).toBe(0);
    expect(entryDraftStore.deleted.size).toBe(0);
    expect(hasPendingEntryWrites()).toBe(false);
  });
});
